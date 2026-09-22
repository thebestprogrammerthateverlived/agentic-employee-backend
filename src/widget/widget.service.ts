import { Injectable } from '@nestjs/common';

import { AgentOrchestratorService } from '../agent/agent-orchestrator.service';
import { renderForWeb, type WebReply } from '../agent/replies/web-renderer';
import { PrismaService } from '../common/services/prisma.service';
import { BUDGET_EXHAUSTED_TEXT } from './widget.constants';
import { WidgetRateLimitService } from './widget-rate-limit.service';

export interface WidgetTurnResult {
  conversationId: string;
  replies: WebReply[];
  /** True when the reply came from a limit rather than the agent. */
  degraded: boolean;
}

/**
 * Runs one widget turn.
 *
 * Deliberately thin: it resolves a conversation, spends a rate-limit token, and
 * hands the message to the SAME `AgentOrchestratorService` that WhatsApp uses.
 * There is no web-specific agent, no web-specific prompt, and no web copy of the
 * grounding rules — that is the whole point of the Phase 1 channel work. If this
 * file ever grows agent logic, something has gone wrong.
 *
 * Unlike WhatsApp, this runs **synchronously** rather than through BullMQ: a
 * person is watching a spinner, so queueing the work would only add latency, and
 * there is no delivery guarantee to preserve (a browser that closes has nothing
 * to receive).
 */
@Injectable()
export class WidgetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orchestrator: AgentOrchestratorService,
    private readonly rateLimit: WidgetRateLimitService,
  ) {}

  /**
   * Find or create this visitor's conversation.
   *
   * Created lazily on the first message, not when the widget loads — otherwise
   * every page view of a busy site would leave an empty conversation behind and
   * the seller's inbox would be unreadable.
   */
  async ensureConversation(businessId: string, visitorId: string): Promise<string> {
    // WEB conversations have phoneNumberId = null. Prisma's compound unique
    // requires a non-null value, so we use findFirst + create with the partial
    // unique index (migration Stage 4) handling DB-level dedup.
    const existing = await this.prisma.conversation.findFirst({
      where: { businessId, channel: 'WEB', customerRef: visitorId, phoneNumberId: null },
      select: { id: true },
    });
    if (existing) {
      await this.prisma.conversation.update({
        where: { id: existing.id },
        data: { lastCustomerMessageAt: new Date() },
      });
      return existing.id;
    }
    const created = await this.prisma.conversation.create({
      data: {
        businessId,
        channel: 'WEB',
        customerRef: visitorId,
        lastCustomerMessageAt: new Date(),
      },
      select: { id: true },
    });
    return created.id;
  }

  async handleMessage(params: {
    businessId: string;
    visitorId: string;
    text: string;
  }): Promise<WidgetTurnResult> {
    const { businessId, visitorId, text } = params;

    const conversationId = await this.ensureConversation(businessId, visitorId);

    // Record what the visitor said before anything can fail, so a conversation
    // the seller reads back is never missing the customer's half.
    await this.prisma.message.create({
      data: { conversationId, role: 'USER', content: text, messageType: 'text' },
    });

    const verdict = await this.rateLimit.consume(businessId, visitorId);
    if (!verdict.allowed && verdict.reason === 'business') {
      // Degrade, never die: the visitor still gets a useful reply and a way to
      // reach a human, and the seller stops paying for tokens.
      await this.prisma.message.create({
        data: {
          conversationId,
          role: 'ASSISTANT',
          content: BUDGET_EXHAUSTED_TEXT,
          messageType: 'text',
        },
      });
      return {
        conversationId,
        replies: [{ type: 'text', body: BUDGET_EXHAUSTED_TEXT }],
        degraded: true,
      };
    }
    if (!verdict.allowed) {
      const body = `You're sending messages faster than I can keep up — give me about ${Math.ceil(
        verdict.retryAfterSeconds / 60,
      )} minute(s) and try again.`;
      return { conversationId, replies: [{ type: 'text', body }], degraded: true };
    }

    const result = await this.orchestrator.processMessage({
      businessId,
      channel: 'WEB',
      customerRef: visitorId,
      // No phone on the web. The orchestrator keeps this field required on
      // purpose (see agent-state.ts) — passing empty is the documented
      // placeholder until phone-assuming tools are audited.
      customerPhone: '',
      conversationId,
      messageContent: text,
      messageType: 'text',
    });

    const rich = result.richMessages ?? [];
    const replies: WebReply[] = rich.map(renderForWeb);

    // The web is not WhatsApp: there is no pair cooldown and no one-message-per-
    // turn rule, so a turn that produced BOTH prose and a product menu can send
    // both. Only skip the text when a rich reply already carries the same words.
    if (result.responseText && rich.length === 0) {
      replies.unshift({ type: 'text', body: result.responseText });
    }

    if (replies.length === 0) {
      // Paused for owner takeover, or silenced by the guardrails. Say something
      // rather than leaving the visitor watching a dead spinner.
      const body = 'Thanks — someone from the team will pick this up shortly.';
      replies.push({ type: 'text', body });
      return { conversationId, replies, degraded: true };
    }

    await this.persistAssistant(conversationId, result.responseText, replies);
    return { conversationId, replies, degraded: false };
  }

  /** Recent turns, oldest first — lets a returning visitor see their thread. */
  async getHistory(businessId: string, visitorId: string, limit = 30) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { businessId, channel: 'WEB', customerRef: visitorId, phoneNumberId: null },
      select: { id: true },
    });
    if (!conversation) return { messages: [] };

    const rows = await this.prisma.message.findMany({
      where: { conversationId: conversation.id },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { role: true, content: true, createdAt: true },
    });

    return {
      messages: rows
        .reverse()
        .map((m) => ({ role: m.role, body: m.content, at: m.createdAt.toISOString() })),
    };
  }

  /**
   * Store the assistant's side as readable text.
   *
   * The seller's conversation view is plain text, so a rich reply is described
   * rather than dumped as JSON — same idea as `describeRichMessage` on the
   * WhatsApp side, but the web shapes differ enough to warrant their own summary.
   */
  private async persistAssistant(
    conversationId: string,
    responseText: string,
    replies: WebReply[],
  ): Promise<void> {
    const parts: string[] = [];
    for (const reply of replies) {
      switch (reply.type) {
        case 'text':
          parts.push(reply.body);
          break;
        case 'image':
          parts.push(reply.caption ? `${reply.caption}\n[photo]` : '[photo]');
          break;
        case 'card':
          parts.push(`${reply.body}\n[card: ${reply.buttons.map((b) => b.title).join(' · ')}]`);
          break;
        case 'menu':
          parts.push(`${reply.body}\n[menu: ${reply.items.map((i) => i.title).join(' · ')}]`);
          break;
        case 'choices':
          parts.push(`${reply.body}\n[options: ${reply.items.map((i) => i.title).join(' · ')}]`);
          break;
        case 'link':
          parts.push(`${reply.body}\n[link: ${reply.buttonText} → ${reply.url}]`);
          break;
      }
    }

    const content = parts.join('\n\n') || responseText;
    if (!content) return;

    await this.prisma.message.create({
      data: {
        conversationId,
        role: 'ASSISTANT',
        content,
        messageType: replies.length === 1 ? replies[0].type : 'text',
      },
    });
  }
}
