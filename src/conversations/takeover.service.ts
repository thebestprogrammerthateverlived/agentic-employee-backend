import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createChatModel } from '../common/llm.factory';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';

import { AgentOrchestratorService } from '../agent/agent-orchestrator.service';
import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  NotificationChannel,
  NotificationType,
} from '../notifications/dto/notification-type.enum';
import { ConversationResumePingQueue } from '../queue/conversation-resume-ping.queue';
import type { ConversationResumePingPayload } from '../queue/conversation-resume-ping-job.types';
import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';
import { PauseReason } from '../generated/prisma/enums';

const INITIAL_PING_DELAY_MS = 30 * 60 * 1000; // 30 min
const REPING_DELAY_MS = 24 * 60 * 60 * 1000; // 24h
const QUIET_WINDOW_MS = 30 * 60 * 1000; // 30 min since last customer message
const MAX_RESUME_PING_ATTEMPTS = 3;

interface ResumeDecision {
  decision: 'RESUME' | 'KEEP_PAUSED' | 'SNOOZE';
  snoozeDelayHours?: number;
}

/**
 * Owner-takeover state machine. Pauses the customer agent and coordinates the
 * "is it quiet enough to resume?" prompts to the owner over WhatsApp.
 *
 * The agent never auto-resumes — it's gated on an owner reply (RESUME / KEEP /
 * SNOOZE) classified heuristically first, then via the fast Gemini model on
 * ambiguous strings.
 */
@Injectable()
export class TakeoverService {
  private readonly logger = new Logger(TakeoverService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly pingQueue: ConversationResumePingQueue,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly sender: WhatsappSenderService,
    // AgentOrchestratorService → forwardRef because AgentModule's
    // AgentOrchestratorService may, on resume, run a queued customer message
    // through the customer agent; the agent module already imports the
    // conversations module indirectly through the inbound worker.
    @Inject(forwardRef(() => AgentOrchestratorService))
    private readonly orchestrator: AgentOrchestratorService,
  ) {}

  // ------------------------------------------------------------------------
  // Public API used by agent + control router + dashboard.
  // ------------------------------------------------------------------------

  async pauseConversation(
    conversationId: string,
    reason: PauseReason,
    summary?: string,
  ): Promise<void> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        businessId: true,
        customerPhone: true,
        customerName: true,
        agentPaused: true,
      },
    });
    if (!conv) {
      throw new NotFoundException('Conversation not found');
    }
    if (conv.agentPaused) {
      // Idempotent — re-pausing is a no-op so the agent can call it safely.
      return;
    }

    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        agentPaused: true,
        pausedReason: reason,
        pausedAt: new Date(),
        pausedSummary: summary,
        // Clear stale resume-flow state from any prior pause cycle.
        resumeRequestedAt: null,
        resumeRequestCount: 0,
        resumeSnoozedUntil: null,
      },
    });

    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const conversationUrl = `${frontendUrl}/conversations/${conversationId}`;

    try {
      await this.notifications.send(
        conv.businessId,
        NotificationType.HUMAN_TAKEOVER_REQUESTED,
        null,
        {
          customerPhone: conv.customerPhone,
          customerName: conv.customerName,
          reason: summary,
          conversationUrl,
        },
      );
    } catch (err) {
      this.logger.warn(
        `pauseConversation: notification send failed for ${conversationId}: ${(err as Error).message}`,
      );
    }

    // First "is it quiet?" ping 30 min later. Worker re-checks state before sending.
    await this.pingQueue.enqueue(
      {
        conversationId,
        businessId: conv.businessId,
        attempt: 1,
      },
      INITIAL_PING_DELAY_MS,
    );
  }

  async recordCustomerMessageWhilePaused(
    conversationId: string,
    msg: { content: string; messageType?: string; whatsappMessageId?: string | null },
  ): Promise<void> {
    await this.prisma.message.create({
      data: {
        conversationId,
        role: 'USER',
        senderRole: 'CUSTOMER',
        agentRespondedAt: null,
        content: msg.content,
        messageType: msg.messageType ?? 'text',
        whatsappMessageId: msg.whatsappMessageId ?? undefined,
      },
    });
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { lastCustomerMessageAt: new Date() },
    });
  }

  async requestResumeFromOwner(conversationId: string): Promise<void> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        businessId: true,
        customerRef: true,
        customerPhone: true,
        customerName: true,
        agentPaused: true,
        pausedReason: true,
        resumeRequestCount: true,
        lastCustomerMessageAt: true,
        resumeSnoozedUntil: true,
      },
    });
    if (!conv || !conv.agentPaused) return;

    // Honour any snooze the owner set on the previous reply.
    if (conv.resumeSnoozedUntil && conv.resumeSnoozedUntil.getTime() > Date.now()) {
      return;
    }

    // Quiet-window guard — only ping if the customer hasn't said anything in
    // the last 30 min. Otherwise the owner is probably still handling them.
    if (conv.lastCustomerMessageAt) {
      const sinceLast = Date.now() - conv.lastCustomerMessageAt.getTime();
      if (sinceLast < QUIET_WINDOW_MS) return;
    }

    if ((conv.resumeRequestCount ?? 0) >= MAX_RESUME_PING_ATTEMPTS) {
      return;
    }

    // Falls back to the channel-neutral ref so a non-WhatsApp conversation still
    // gets a readable label instead of "null" in the owner's prompt.
    const customerPhoneMasked = this.maskPhone(conv.customerPhone ?? conv.customerRef);

    try {
      await this.notifications.send(
        conv.businessId,
        NotificationType.RESUME_AGENT_PROMPT,
        NotificationChannel.WHATSAPP,
        {
          reason: conv.pausedReason ?? undefined,
          customerName: conv.customerName ?? customerPhoneMasked,
        },
      );
    } catch (err) {
      this.logger.warn(
        `requestResumeFromOwner: ping send failed for ${conversationId}: ${(err as Error).message}`,
      );
    }

    const nextCount = (conv.resumeRequestCount ?? 0) + 1;
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        resumeRequestedAt: new Date(),
        resumeRequestCount: nextCount,
      },
    });

    if (nextCount < MAX_RESUME_PING_ATTEMPTS) {
      await this.pingQueue.enqueue(
        {
          conversationId,
          businessId: conv.businessId,
          attempt: nextCount + 1,
        },
        REPING_DELAY_MS,
      );
    }
  }

  /**
   * BullMQ worker entry point — see ConversationResumePingWorker.
   * Aborts if the conversation already resumed or the snooze window is still open.
   */
  async firePingAttempt(payload: ConversationResumePingPayload): Promise<void> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: payload.conversationId },
      select: { agentPaused: true },
    });
    if (!conv || !conv.agentPaused) return;
    await this.requestResumeFromOwner(payload.conversationId);
  }

  async processOwnerResumeReply(
    businessId: string,
    _ownerPhone: string,
    message: string,
  ): Promise<{ matched: boolean; decision?: ResumeDecision; conversationId?: string }> {
    // Find the most-recently-paused conversation for this business that's
    // currently awaiting an owner resume reply.
    const conv = await this.prisma.conversation.findFirst({
      where: {
        businessId,
        agentPaused: true,
        resumeRequestedAt: { not: null },
      },
      orderBy: { resumeRequestedAt: 'desc' },
      select: { id: true },
    });
    if (!conv) {
      return { matched: false };
    }

    const decision = await this.classifyOwnerReply(message);

    if (decision.decision === 'RESUME') {
      await this.resumeConversation(conv.id);
    } else if (decision.decision === 'SNOOZE') {
      const hours = decision.snoozeDelayHours ?? 1;
      const until = new Date(Date.now() + hours * 60 * 60 * 1000);
      await this.prisma.conversation.update({
        where: { id: conv.id },
        data: { resumeSnoozedUntil: until },
      });
      // Re-enqueue a single delayed ping at the snooze deadline.
      await this.pingQueue.enqueue(
        {
          conversationId: conv.id,
          businessId,
          attempt: 99, // sentinel — purely for jobId uniqueness
        },
        hours * 60 * 60 * 1000,
      );
    }
    // KEEP_PAUSED is a no-op — owner is still handling.

    return { matched: true, decision, conversationId: conv.id };
  }

  /**
   * Resume the agent on a conversation:
   *   - clears all paused/resume state
   *   - writes a SYSTEM message summarising what happened during the pause
   *   - reruns the customer agent on the latest queued customer message so the
   *     customer doesn't have to send another message to get a response.
   */
  async resumeConversation(conversationId: string): Promise<void> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        businessId: true,
        channel: true,
        customerRef: true,
        customerPhone: true,
        agentPaused: true,
        pausedAt: true,
      },
    });
    if (!conv) throw new NotFoundException('Conversation not found');
    if (!conv.agentPaused) return;

    // Snapshot the queued customer messages (those without an agent response
    // since the pause) so we can summarise + replay the latest one.
    const queuedSince = conv.pausedAt ?? new Date(0);
    const queued = await this.prisma.message.findMany({
      where: {
        conversationId,
        senderRole: 'CUSTOMER',
        agentRespondedAt: null,
        createdAt: { gte: queuedSince },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, content: true, messageType: true, createdAt: true },
    });

    const summary = this.summariseQueue(queued);
    await this.prisma.$transaction([
      this.prisma.conversation.update({
        where: { id: conversationId },
        data: {
          agentPaused: false,
          pausedReason: null,
          pausedAt: null,
          pausedSummary: null,
          resumeRequestedAt: null,
          resumeRequestCount: 0,
          resumeSnoozedUntil: null,
        },
      }),
      this.prisma.message.create({
        data: {
          conversationId,
          role: 'SYSTEM',
          senderRole: 'SYSTEM',
          content: summary,
          messageType: 'text',
        },
      }),
    ]);

    // Replay the latest queued customer message so the agent gets to respond.
    const latest = queued.at(-1);
    if (latest) {
      try {
        await this.orchestrator.processMessage({
          businessId: conv.businessId,
          // Replay on whatever channel the conversation actually lives on, so
          // the agent resumes against the same state key it was paused on.
          channel: conv.channel,
          customerRef: conv.customerRef,
          // Phone-shaped tools still need a real number; on a channel without
          // one they get an empty string and refuse rather than act on a fake.
          customerPhone: conv.customerPhone ?? '',
          conversationId,
          messageContent: latest.content,
          messageType: latest.messageType ?? 'text',
        });
        await this.prisma.message.updateMany({
          where: { id: latest.id, agentRespondedAt: null },
          data: { agentRespondedAt: new Date() },
        });
      } catch (err) {
        this.logger.warn(
          `resumeConversation: replay failed for ${conversationId}: ${(err as Error).message}`,
        );
      }
    }
  }

  async ownerManualReply(
    conversationId: string,
    body: string,
    ownerUserId: string,
  ): Promise<void> {
    if (!body?.trim()) {
      throw new BadRequestException('Reply body is required');
    }
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, businessId: true, channel: true, customerPhone: true, phoneNumberId: true },
    });
    if (!conv) throw new NotFoundException('Conversation not found');
    if (conv.businessId !== ownerUserId) {
      // ownerUserId is actually the businessId from the JWT; treat a mismatch
      // as 404 (defence-in-depth row-level isolation).
      throw new NotFoundException('Conversation not found');
    }
    // This path sends over Meta, so it needs a real phone number. A conversation
    // on a non-WhatsApp channel has none — fail loudly rather than hand `null` to
    // the Graph API, which would 400 with something far less obvious.
    if (conv.channel !== 'WHATSAPP' || !conv.customerPhone) {
      throw new BadRequestException(
        `Manual reply over WhatsApp is not available for a ${conv.channel} conversation`,
      );
    }
    const customerPhone = conv.customerPhone;
    if (!conv.phoneNumberId) {
      throw new BadRequestException('This conversation has no WhatsApp sending number');
    }
    const ctx = await this.sender.getTenantContextForNumber(conv.phoneNumberId, conv.businessId);

    try {
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        customerPhone,
        { type: 'text', body },
        { ctx, businessId: conv.businessId },
      );
    } catch (err) {
      this.logger.error(
        `ownerManualReply: send failed for ${conversationId}: ${(err as Error).message}`,
      );
      throw err;
    }

    await this.prisma.message.create({
      data: {
        conversationId,
        role: 'ASSISTANT',
        senderRole: 'OWNER_MANUAL',
        content: body,
        messageType: 'text',
      },
    });
  }

  async manualPause(conversationId: string, businessId: string): Promise<void> {
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, businessId: true, agentPaused: true },
    });
    if (!conv || conv.businessId !== businessId) {
      throw new NotFoundException('Conversation not found');
    }
    if (conv.agentPaused) return;
    await this.pauseConversation(
      conversationId,
      'OWNER_MANUAL',
      'Owner paused the agent manually from the dashboard.',
    );
  }

  // ------------------------------------------------------------------------
  // Internals.
  // ------------------------------------------------------------------------

  private maskPhone(phone: string): string {
    if (!phone || phone.length <= 4) return phone;
    return `***${phone.slice(-4)}`;
  }

  private summariseQueue(
    queued: { content: string; createdAt: Date }[],
  ): string {
    if (!queued.length) {
      return 'Owner has resumed agent.';
    }
    const first = queued[0]!.content.slice(0, 120);
    const last = queued[queued.length - 1]!.content.slice(0, 120);
    return queued.length === 1
      ? `Owner has resumed agent. While paused, customer sent 1 message: "${first}".`
      : `Owner has resumed agent. While paused, customer sent ${queued.length} messages. First: "${first}". Last: "${last}".`;
  }

  /**
   * Heuristic regex first; falls through to Gemini Fast for ambiguous strings.
   */
  private async classifyOwnerReply(message: string): Promise<ResumeDecision> {
    const m = message.trim();
    if (!m) return { decision: 'KEEP_PAUSED' };

    // Snooze patterns — check before yes/no because "wait 1h" should snooze.
    const snoozeMatch =
      m.match(/(?:wait|pause|snooze|hold|in|for|after)\s+(\d+)\s*(h|hour|hours|hr|hrs|m|min|mins|minute|minutes)\b/i) ??
      m.match(/^(\d+)\s*(h|hour|hours|hr|hrs)\b/i);
    if (snoozeMatch) {
      const n = Number(snoozeMatch[1]);
      const unit = snoozeMatch[2]!.toLowerCase();
      const isMin = unit.startsWith('m');
      const hours = isMin ? Math.max(1, Math.round(n / 60)) : n;
      return { decision: 'SNOOZE', snoozeDelayHours: hours };
    }
    if (/\btomorrow\b/i.test(m)) {
      return { decision: 'SNOOZE', snoozeDelayHours: 24 };
    }
    if (/\bnext week\b/i.test(m)) {
      return { decision: 'SNOOZE', snoozeDelayHours: 24 * 7 };
    }

    if (/^(yes|y|ok|okay|go|resume|continue|sure)\b/i.test(m)) {
      return { decision: 'RESUME' };
    }
    if (/^(no|n|wait|not yet|hold|pause)\b/i.test(m)) {
      return { decision: 'KEEP_PAUSED' };
    }

    // Ambiguous → LLM. Fall back to KEEP_PAUSED on any error.
    if (!process.env.AWS_BEARER_TOKEN_BEDROCK) return { decision: 'KEEP_PAUSED' };

    const llm = createChatModel({ temperature: 0, maxTokens: 64 });

    try {
      const out = await llm.invoke([
        new SystemMessage(
          'You classify a single owner WhatsApp reply about whether to RESUME the AI sales agent on a paused conversation. ' +
            'Output ONLY one of: RESUME | KEEP_PAUSED | SNOOZE <hours>. SNOOZE means wait N hours before asking again.',
        ),
        new HumanMessage(m),
      ]);
      const raw = typeof out.content === 'string' ? out.content : JSON.stringify(out.content);
      const normalized = raw.trim().toUpperCase();
      if (normalized.startsWith('RESUME')) return { decision: 'RESUME' };
      if (normalized.startsWith('SNOOZE')) {
        const n = Number((normalized.match(/(\d+)/) ?? [])[1] ?? 1);
        return { decision: 'SNOOZE', snoozeDelayHours: Number.isFinite(n) && n > 0 ? n : 1 };
      }
      return { decision: 'KEEP_PAUSED' };
    } catch (err) {
      this.logger.warn(
        `classifyOwnerReply: LLM fallback failed: ${(err as Error).message}`,
      );
      return { decision: 'KEEP_PAUSED' };
    }
  }
}
