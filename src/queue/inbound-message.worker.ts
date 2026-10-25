import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DelayedError, Job, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';

import { RedisService } from '../common/services/redis.service';
import { PrismaService } from '../common/services/prisma.service';
import { ControlRouterService } from '../whatsapp/control-router.service';
import { ConversationWindowService } from '../whatsapp/conversation-window.service';
import { WhatsappRecipientPolicyService } from '../whatsapp/whatsapp-recipient-policy.service';
import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';
import { AgentOrchestratorService } from '../agent/agent-orchestrator.service';
import {
  describeRichMessage,
  renderForWhatsapp,
  richMessageImageUrl,
  richMessageType,
} from '../agent/replies/whatsapp-renderer';
import { BULLMQ_CONNECTION, INBOUND_QUEUE_NAME } from './constants';
import { InboundMessageQueue } from './inbound-message.queue';
import { OrderCheckoutQueue } from './order-checkout.queue';
import { ORDER_ACK_TEXT } from '../catalog/checkout-state';
import type { InboundJobPayload } from './inbound-job.types';

// All three of these services come from modules QueueModule imports via
// forwardRef (WhatsappModule and AgentModule). When the module import is a
// forwardRef, Nest also requires @Inject(forwardRef(...)) on each consuming
// constructor parameter from that module, otherwise resolution races the
// not-yet-defined class.

const LOCK_TTL_MS = 30_000;
const CONTENTION_DELAY_MS = 2_000;

const RELEASE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

@Injectable()
export class InboundMessageWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InboundMessageWorker.name);
  private worker!: Worker<InboundJobPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly controlRouter: ControlRouterService,
    private readonly sender: WhatsappSenderService,
    private readonly agentOrchestrator: AgentOrchestratorService,
    // Same-module provider — used to drain the debounce buffer (improvement #5).
    private readonly inboundQueue: InboundMessageQueue,
    // Same-module provider — enqueues the native-cart checkout after the ack.
    private readonly orderCheckout: OrderCheckoutQueue,
    // Marks the 24h customer-service window open on every inbound (WhatsappModule).
    private readonly window: ConversationWindowService,
    private readonly recipientPolicy: WhatsappRecipientPolicyService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<InboundJobPayload>(
      INBOUND_QUEUE_NAME,
      async (job, token) => this.process(job, token),
      { connection: this.connection, concurrency: 10 },
    );

    this.worker.on('failed', (job, err) => {
      this.logger.error(
        `Job ${job?.id} failed after ${job?.attemptsMade} attempts: ${err.message}`,
      );
    });

    this.logger.log('InboundMessageWorker started (concurrency=10)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }

  private async process(job: Job<InboundJobPayload>, token?: string): Promise<void> {
    const { surface } = job.data;
    const lockKey = this.lockKeyFor(job.data);
    const lockToken = randomUUID();

    const acquired = await this.redis.set(lockKey, lockToken, 'PX', LOCK_TTL_MS, 'NX');

    if (acquired !== 'OK') {
      this.logger.debug(
        `Lock contention on ${lockKey}, delaying job ${job.id} by ${CONTENTION_DELAY_MS}ms`,
      );
      await job.moveToDelayed(Date.now() + CONTENTION_DELAY_MS, token);
      throw new DelayedError();
    }

    try {
      if (surface === 'tenant') {
        await this.processTenantMessage(job.data);
      } else {
        await this.processControlMessage(job.data);
      }
    } finally {
      await this.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, lockToken);
    }
  }

  private lockKeyFor(data: InboundJobPayload): string {
    if (data.surface === 'control') {
      return `lock:owner:${data.ownerPhone}`;
    }
    return `lock:conv:${data.businessId}:${data.customerPhone}`;
  }

  private async processTenantMessage(data: InboundJobPayload): Promise<void> {
    const { businessId, customerPhone, conversationId, messageType, phoneNumberId } = data;

    if (!businessId || !customerPhone || !conversationId) {
      this.logger.warn(`Tenant message missing required fields: ${data.messageId}`);
      return;
    }

    // Stage 4: resolve sender context per-number when phoneNumberId is available,
    // else fall back to the business primary (pre-Stage-4 jobs in flight).
    if (!phoneNumberId) return;
    const ctx = await this.sender.getTenantContextForNumber(phoneNumberId, businessId);

    // Only the signed webhook records actual inbound time. Retrying an old job
    // must neither reopen the window nor run the agent after opt-out.
    const recipientState = await this.recipientPolicy.getState(ctx.phoneNumberId, customerPhone);
    if (recipientState?.optedOutAt || !(await this.window.isOpen(ctx.phoneNumberId, customerPhone))) return;

    // Native cart checkout (order webhook) — ack instantly (ack-first), then drive
    // the checkout in the background (OrderCheckoutWorker: JIT catalog pull →
    // price → confirmation card). Skips the typing indicator + the unsupported-
    // type fallback below.
    if (messageType === 'order') {
      if (data.order?.items?.length) {
        await this.sender.sendMessageRateLimited(
          ctx.phoneNumberId,
          customerPhone,
          { type: 'text', body: ORDER_ACK_TEXT },
          { ctx, businessId },
        );
        await this.prisma.message.create({
          data: {
            conversationId,
            role: 'ASSISTANT',
            content: ORDER_ACK_TEXT,
            messageType: 'text',
          },
        });
        await this.orderCheckout.enqueue({
          businessId,
          customerPhone,
          conversationId,
          order: data.order,
        });
      } else {
        this.logger.warn(`[tenant ${businessId}] order webhook with no items — ignoring`);
      }
      return;
    }

    // Typing indicator (also marks the customer's message read → two blue ticks)
    // while the agent thinks. Fire-and-forget; auto-dismisses on our reply or 25s.
    // Meta guidance: only show it if we're actually going to respond — so skip it
    // when the conversation is paused for owner takeover (the owner replies, not
    // the AI), which would otherwise leave a misleading "typing…" bubble.
    if (
      messageType === 'text' ||
      messageType === 'interactive' ||
      messageType === 'button'
    ) {
      const conv = await this.prisma.conversation.findUnique({
        where: { id: conversationId },
        select: { agentPaused: true },
      });
      if (!conv?.agentPaused) {
        void this.sender.sendTypingIndicator(
          ctx,
          data.whatsappMessageId ?? data.messageId,
        );
      }
    }

    // Unsupported message types get a graceful fallback
    if (messageType !== 'text' && messageType !== 'interactive' && messageType !== 'button') {
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        customerPhone,
        {
          type: 'text',
          body: "I can only read text messages for now. Please type your question and I'll be happy to help!",
        },
        { ctx, businessId },
      );
      return;
    }

    // Improvement #5 — debounce drain. For a debounced job, read the coalesced
    // buffer (all messages that arrived during the window) and run the agent
    // ONCE on the joined text. We hold lock:conv:* (acquired in process()) for
    // the whole drain→run, so a buffer written after we drained schedules its
    // own follow-up job rather than racing this run.
    let content: string;
    if (data.debounced) {
      const drained = await this.inboundQueue.drainBuffer(businessId, customerPhone);
      if (drained === null) {
        // Empty buffer → a duplicate/raced debounce job. No-op (its messages
        // were already processed by the job that won the window).
        this.logger.debug(
          `[tenant ${businessId}] empty debounce buffer for ${customerPhone} — skipping`,
        );
        return;
      }
      content = drained;
    } else {
      content = data.content;
    }

    this.logger.log(
      `[tenant ${businessId}] running agent for msg=${data.messageId} from=${customerPhone}` +
        (data.debounced ? ' (debounced batch)' : ''),
    );

    const result = await this.agentOrchestrator.processMessage({
      businessId,
      // This worker only ever drains the WhatsApp inbound queue. The web widget
      // calls the orchestrator directly (synchronously, for streaming) rather
      // than going through BullMQ, so this stays hard-coded.
      channel: 'WHATSAPP',
      customerRef: customerPhone,
      customerPhone,
      conversationId,
      messageContent: content,
      messageType,
      phoneConfig: data.phoneConfig,
    });

    const richMessages = result.richMessages ?? [];

    // Paused / silenced handoff: orchestrator returns empty text AND no rich
    // messages when the takeover or breach gate fires. Don't write/send a reply.
    if (!result.responseText && richMessages.length === 0) {
      this.logger.debug(
        `[tenant ${businessId}] paused — skipping assistant message persistence/send`,
      );
      return;
    }

    // Rich reply path — the agent answered with a product card / tappable menu /
    // image (its own body carries the message, so we do NOT also send the text).
    // One rich message per turn maps to the existing single send and dodges the
    // 1-msg/6s pair cooldown; if more than one was queued we send the first and
    // log the rest (rare — the prompt asks for one rich message per reply).
    if (richMessages.length > 0) {
      if (richMessages.length > 1) {
        this.logger.warn(
          `[tenant ${businessId}] agent queued ${richMessages.length} rich messages; ` +
            `sending the first, dropping ${richMessages.length - 1}`,
        );
      }
      // The sending edge: neutral reply in, WhatsApp payload out. Everything
      // below this line — transcript text, message type, attachment — describes
      // what was ACTUALLY sent, so it all works off the rendered payload.
      const rich = renderForWhatsapp(richMessages[0]);
      const imageUrl = richMessageImageUrl(rich);
      await this.prisma.message.create({
        data: {
          conversationId,
          role: 'ASSISTANT',
          content: describeRichMessage(rich),
          messageType: richMessageType(rich),
          attachments: (imageUrl
            ? [{ url: imageUrl, mime: 'image/*' }]
            : []) as object,
        },
      });
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        customerPhone,
        rich,
        { ctx, businessId },
      );
      return;
    }

    // Plain-text reply.
    await this.prisma.message.create({
      data: {
        conversationId,
        role: 'ASSISTANT',
        content: result.responseText,
        messageType: result.responseType,
      },
    });
    await this.sender.sendMessageRateLimited(
      ctx.phoneNumberId,
      customerPhone,
      {
        type: 'text',
        body: result.responseText,
      },
      { ctx, businessId },
    );
  }

  private async processControlMessage(data: InboundJobPayload): Promise<void> {
    if (!data.phoneNumberId || !data.ownerPhone) return;
    const state = await this.recipientPolicy.getState(data.phoneNumberId, data.ownerPhone);
    if (state?.optedOutAt || !(await this.window.isOpen(data.phoneNumberId, data.ownerPhone))) return;
    await this.controlRouter.route(data);
  }
}
