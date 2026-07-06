import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DelayedError, Job, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';

import { RedisService } from '../common/services/redis.service';
import { PrismaService } from '../common/services/prisma.service';
import { ControlRouterService } from '../whatsapp/control-router.service';
import { ConversationWindowService } from '../whatsapp/conversation-window.service';
import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';
import { AgentOrchestratorService } from '../agent/agent-orchestrator.service';
import { BULLMQ_CONNECTION, INBOUND_QUEUE_NAME } from './constants';
import { InboundMessageQueue } from './inbound-message.queue';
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
    // Marks the 24h customer-service window open on every inbound (WhatsappModule).
    private readonly window: ConversationWindowService,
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
    const { businessId, customerPhone, conversationId, messageType } = data;

    if (!businessId || !customerPhone || !conversationId) {
      this.logger.warn(`Tenant message missing required fields: ${data.messageId}`);
      return;
    }

    // A customer just messaged → (re)open the 24h customer-service window. This
    // is what lets outside-window transactional sends know to fall back to a
    // template (see OutboundNotificationService). Any inbound type counts.
    await this.window.markOpen(businessId, customerPhone);

    // Unsupported message types get a graceful fallback
    if (messageType !== 'text' && messageType !== 'interactive' && messageType !== 'button') {
      const ctx = await this.sender.getTenantContext(businessId);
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
      customerPhone,
      conversationId,
      messageContent: content,
      messageType,
    });

    // Paused-conversation handoff: orchestrator returns empty text when the
    // takeover gate fires (queued + silent). Don't write/send a fake reply.
    if (!result.responseText) {
      this.logger.debug(
        `[tenant ${businessId}] paused — skipping assistant message persistence/send`,
      );
      return;
    }

    // Save assistant response to DB
    await this.prisma.message.create({
      data: {
        conversationId,
        role: 'ASSISTANT',
        content: result.responseText,
        messageType: result.responseType,
      },
    });

    // Send reply via WhatsApp
    const ctx = await this.sender.getTenantContext(businessId);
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
    await this.controlRouter.route(data);
  }
}
