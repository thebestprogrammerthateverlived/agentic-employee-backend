import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { forwardRef, Inject } from '@nestjs/common';

import { StockAgentService } from '../agent/stock-agent/stock-agent.service';
import { SupportAgentService } from '../agent/support-agent/support-agent.service';
import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { TakeoverService } from '../conversations/takeover.service';
import type { InboundJobPayload } from '../queue/inbound-job.types';
import { parseSlashCommand, type ParsedSlashCommand } from './slash-commands';
import { WhatsappSenderService } from './whatsapp-sender.service';

/** MVP currency formatter (NGN). */
function formatNaira(amount: number | string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  return `₦${n.toLocaleString('en-NG')}`;
}

/**
 * Heuristic dispatcher for the verified-owner control surface.
 *
 * Keywords are intentionally cheap and conservative — a true STOCK hit means
 * the message is clearly a stock command. If neither side matches, we fall
 * through to OTHER and route to the stock agent's LLM classifier (which will
 * itself return OTHER and ask one clarifying question), avoiding an extra
 * Gemini call most of the time.
 *
 * P7 (platform support agent) is being built in a parallel branch. When it
 * lands, this dispatcher should keep the SUPPORT keyword set and route into
 * `PlatformSupportService.handle…` from there. The integration point is the
 * `routeVerifiedOwner` switch below — do not collapse the cases.
 */
const STOCK_KEYWORDS = [
  'sold',
  'stock',
  'restock',
  'add ',
  'remove ',
  'delete ',
  'discontinue',
  'set ',
  'how much',
  'how many',
  "what's low",
  'whats low',
  'what is low',
  'low stock',
  "what's out",
  'whats out',
  'out of stock',
  'inventory',
  'price ',
  'category',
  'yes',
  'confirm',
  'apply',
  'cancel',
  'nevermind',
  'never mind',
];

const SUPPORT_KEYWORDS = [
  'how do i',
  'how can i',
  'why is',
  'why does',
  'payment',
  'payout',
  'subaccount',
  'flutterwave',
  'meta',
  'whatsapp number',
  'embedded',
  'verification',
  'verify',
  'billing',
  'invoice',
  'refund',
  'support',
  'help',
  'bug',
  'error',
  'broken',
  'not working',
  // Customer recall — routes to the support agent, which has the grounded
  // find_customer / get_customer_recall tools.
  'remember',
  'recall',
  'who is',
  'who was',
  'which customer',
  'last customer',
  'my customers',
  'customer named',
  'look up',
  'lookup',
];

// Inbound types we treat as "textual" on the control surface — a tapped list row
// or reply button arrives as 'interactive' (its label is already in `content`);
// a template quick-reply arrives as 'button'. Without this the owner-menu taps
// would hit the non-text fallback and never route.
const TEXTUAL_TYPES = new Set(['text', 'interactive', 'button']);

// Greeting / "what can I do" openers that should surface the owner capabilities
// menu instead of being routed straight to stock/support. Kept tight so a
// specific request ("help with my payout") still routes normally.
const MENU_TRIGGERS_EXACT = new Set([
  'hi',
  'hello',
  'hey',
  'yo',
  'menu',
  'main menu',
  'start',
  'options',
  'commands',
  'help',
  'what can i do',
  'what can you do',
  'what do you do',
  'who are you',
  'good morning',
  'good afternoon',
  'good evening',
]);

function isOwnerMenuTrigger(message: string): boolean {
  const t = message.trim().toLowerCase().replace(/[!.?,]+$/g, '').trim();
  if (!t) return false;
  if (MENU_TRIGGERS_EXACT.has(t)) return true;
  // Short greetings like "hi there" / "good morning boss".
  if (t.length <= 18 && /^(hi|hello|hey|good (morning|afternoon|evening))\b/.test(t)) {
    return true;
  }
  return false;
}

type OwnerIntent = 'STOCK' | 'SUPPORT' | 'OTHER';

function classifyByKeyword(message: string): OwnerIntent {
  const m = message.trim().toLowerCase();
  if (!m) return 'OTHER';

  // Stock and support overlap on a few words (e.g. "help" + "set"); but the
  // stock agent owns review-list confirmation flow, so plain CONFIRM/CANCEL
  // tokens MUST go to stock. Check stock first.
  for (const kw of STOCK_KEYWORDS) {
    if (m.startsWith(kw) || m.includes(' ' + kw) || m === kw.trim()) return 'STOCK';
  }
  for (const kw of SUPPORT_KEYWORDS) {
    if (m.startsWith(kw) || m.includes(' ' + kw)) return 'SUPPORT';
  }
  return 'OTHER';
}

@Injectable()
export class ControlRouterService {
  private readonly logger = new Logger(ControlRouterService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly sender: WhatsappSenderService,
    private readonly stockAgent: StockAgentService,
    private readonly supportAgent: SupportAgentService,
    // forwardRef — TakeoverService lives in ConversationsModule which forwardRefs
    // WhatsappModule for the manual-reply send path. Bidirectional cycle.
    @Inject(forwardRef(() => TakeoverService))
    private readonly takeover: TakeoverService,
  ) {}

  async route(data: InboundJobPayload): Promise<void> {
    const senderPhone = data.ownerPhone!;

    const business = await this.prisma.business.findUnique({
      where: { ownerPhone: senderPhone },
      select: { id: true, ownerWhatsappVerified: true },
    });

    if (!business) {
      await this.handleStranger(senderPhone);
      return;
    }

    if (!business.ownerWhatsappVerified) {
      await this.handleUnverifiedOwner(senderPhone);
      return;
    }

    // RESUME_REPLY pre-check: if the owner has any conversation currently
    // awaiting a resume reply, try to interpret this message as one BEFORE
    // sending it through stock/support routing. A matched reply short-circuits.
    if (TEXTUAL_TYPES.has(data.messageType)) {
      const hasPending = await this.prisma.conversation.findFirst({
        where: {
          businessId: business.id,
          agentPaused: true,
          resumeRequestedAt: { not: null },
        },
        select: { id: true },
      });
      const hasStockReview =
        (await this.redis.exists(`agent:stock:state:${business.id}`)) > 0;
      // Explicit human requests always take priority. A bare NO answers the
      // support offer only when it cannot be a stock/resume confirmation.
      const supportReply = await this.supportAgent.tryHandleHumanEscalation(
        business.id,
        data.content,
        { allowNegativeReply: !hasPending && !hasStockReview },
      );
      if (supportReply !== null) {
        try {
          const ctx = this.sender.getControlContext();
          await this.sender.sendMessageRateLimited(
            ctx.phoneNumberId,
            senderPhone,
            { type: 'text', body: supportReply },
            { ctx, useControl: true },
          );
        } catch (err) {
          this.logger.warn(
            `[control] support escalation reply failed for ${senderPhone}: ${(err as Error).message}`,
          );
        }
        return;
      }
      if (hasPending && this.looksLikeResumeReply(data.content)) {
        const result = await this.takeover.processOwnerResumeReply(
          business.id,
          senderPhone,
          data.content,
        );
        if (result.matched) {
          const ack = this.ackForDecision(result.decision?.decision);
          try {
            const ctx = this.sender.getControlContext();
            await this.sender.sendMessageRateLimited(
              ctx.phoneNumberId,
              senderPhone,
              { type: 'text', body: ack },
              { ctx, useControl: true },
            );
          } catch (err) {
            this.logger.warn(
              `[control] resume ack send failed for ${senderPhone}: ${(err as Error).message}`,
            );
          }
          return;
        }
      }
    }

    await this.handleVerifiedOwner(business.id, senderPhone, data);
  }

  private looksLikeResumeReply(message: string): boolean {
    const m = message.trim().toLowerCase();
    if (!m) return false;
    return (
      /^(yes|y|ok|okay|go|resume|continue|sure|no|n|wait|not yet|hold|pause)\b/.test(
        m,
      ) || /\b(\d+\s*(h|hour|hours|hr|hrs|min|mins|minute|minutes)|tomorrow|next week)\b/.test(m)
    );
  }

  private ackForDecision(d?: 'RESUME' | 'KEEP_PAUSED' | 'SNOOZE'): string {
    if (d === 'RESUME') return 'Got it — agent is back on. I will reply to the customer now.';
    if (d === 'SNOOZE') return "Got it — I'll snooze the reminder.";
    return 'Got it — agent will stay paused.';
  }

  private async handleStranger(phone: string): Promise<void> {
    const key = `ctrl:stranger:${phone}`;
    const alreadySent = await this.redis.get(key);

    if (alreadySent) {
      this.logger.debug(`[control] stranger ${phone} already replied to — ignoring`);
      return;
    }

    // Mark as replied BEFORE sending — even if send fails (Meta test-mode
    // restrictions, invalid number, etc.), we don't want to retry or spam.
    await this.redis.set(key, '1', 'EX', 86400);

    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const signupUrl = `${frontendUrl}/signup`;

    try {
      const ctx = this.sender.getControlContext();
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        phone,
        {
          type: 'cta_url',
          body:
            "Hi! This WhatsApp number is only for registered AgentEmployee business owners — " +
            "it looks like you're not signed up on our platform yet. Tap below to create your " +
            'account and get your own AI sales agent for WhatsApp.',
          buttonText: 'Sign up',
          url: signupUrl,
        },
        { ctx, useControl: true },
      );
      this.logger.log(`[control] sent one-time signup link to stranger ${phone}`);
    } catch (err) {
      this.logger.warn(`[control] failed to send stranger reply to ${phone}: ${(err as Error).message}`);
    }
  }

  private async handleUnverifiedOwner(phone: string): Promise<void> {
    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const verifyLink = `${frontendUrl}/onboarding/verify?phone=${encodeURIComponent(phone)}`;

    try {
      const ctx = this.sender.getControlContext();
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        phone,
        {
          type: 'cta_url',
          body:
            'Your account is registered but verification is not complete. ' +
            'Tap below to request an email code and start managing your store.',
          buttonText: 'Verify Now',
          url: verifyLink,
        },
        { ctx, useControl: true },
      );
      this.logger.log(`[control] sent verification link to unverified owner ${phone}`);
    } catch (err) {
      this.logger.warn(`[control] failed to send verification link to ${phone}: ${(err as Error).message}`);
    }
  }

  /**
   * Deterministic owner slash commands. Returns true when it handled + replied
   * (caller stops), false to fall through to normal keyword routing.
   */
  private async handleOwnerSlashCommand(
    slash: ParsedSlashCommand,
    businessId: string,
    senderPhone: string,
  ): Promise<boolean> {
    const reply = async (body: string): Promise<void> => {
      try {
        const ctx = this.sender.getControlContext();
        await this.sender.sendMessageRateLimited(
          ctx.phoneNumberId,
          senderPhone,
          { type: 'text', body },
          { ctx, useControl: true },
        );
      } catch (err) {
        this.logger.warn(
          `[control] slash reply failed for ${senderPhone}: ${(err as Error).message}`,
        );
      }
    };

    switch (slash.command) {
      case 'menu':
      case 'help':
      case 'start':
      case 'commands':
        await this.sendOwnerMenu(businessId, senderPhone);
        return true;

      case 'stock':
        await reply(
          "Sure — tell me the stock change and I'll handle it. For example:\n" +
            "'sold 3 Air Max 90', 'restock 10 Nike caps', or 'set price of Essentials Hoodie to 35000'.",
        );
        return true;

      case 'recall':
      case 'customer':
        await reply(
          "Sure — which customer? Send their name or phone number and I'll pull up what we have on record.",
        );
        return true;

      case 'orders':
      case 'order': {
        const order = await this.prisma.order.findFirst({
          where: { businessId },
          orderBy: { createdAt: 'desc' },
          include: { items: { select: { productName: true, quantity: true } } },
        });
        if (!order) {
          await reply("No orders yet — once a customer buys, it'll show up here.");
          return true;
        }
        const items = order.items
          .map((i) => `${i.quantity}× ${i.productName}`)
          .join(', ');
        await reply(
          `Your latest order: ${items} — ${formatNaira(order.totalAmount.toString())}.\n` +
            `Payment: ${order.paymentStatus.toLowerCase()} · Status: ${order.orderStatus.toLowerCase()}.\n` +
            `Customer: ${order.customerPhone}.`,
        );
        return true;
      }

      default:
        return false; // unknown /command → fall through to normal routing
    }
  }

  /**
   * Owner capabilities menu — the owner-side equivalent of the customer welcome
   * menu. Sends a tappable list of what the owner can do over WhatsApp. Each row
   * label is chosen so that tapping it (which sends the label back as the next
   * message) routes correctly through the normal keyword dispatcher.
   */
  private async sendOwnerMenu(businessId: string, senderPhone: string): Promise<void> {
    let firstName = '';
    try {
      const biz = await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { ownerName: true },
      });
      firstName = (biz?.ownerName ?? '').trim().split(/\s+/)[0] ?? '';
    } catch {
      // best-effort personalisation only
    }
    const header = firstName ? `Hi ${firstName} 👋` : 'Hi 👋';

    try {
      const ctx = this.sender.getControlContext();
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        senderPhone,
        {
          type: 'interactive_list',
          header,
          body:
            "Here's what I can help you do — tap an option below, or just type what you need " +
            '(like "sold 3 Air Max" or "remember 0803…").',
          buttonText: 'What I can do',
          footer: 'AgentEmployee',
          sections: [
            {
              rows: [
                {
                  id: 'menu:stock',
                  title: 'Update my stock',
                  description: 'Add, remove, restock, or change prices',
                },
                {
                  id: 'menu:recall',
                  title: 'Recall a customer',
                  description: 'Look up who chatted or bought from you',
                },
                {
                  id: 'menu:orders',
                  title: 'Orders & payments',
                  description: 'Your latest order and payout status',
                },
                {
                  id: 'menu:help',
                  title: 'Get help / support',
                  description: 'Ask a question or reach a human',
                },
              ],
            },
          ],
        },
        { ctx, useControl: true },
      );
      this.logger.log(`[control] sent owner menu to ${senderPhone}`);
    } catch (err) {
      this.logger.warn(
        `[control] failed to send owner menu to ${senderPhone}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Verified-owner dispatcher (P6 stock agent + P7 platform support).
   *
   * Disambiguation strategy:
   *  1. Keyword pass — STOCK / SUPPORT / OTHER.
   *  2. If pending stock review exists (Redis), force STOCK so short replies
   *     like "yes" / "no" / "ok" complete the existing flow.
   *  3. STOCK → StockAgentService (P6).
   *  4. SUPPORT → PlatformSupportService (P7, parallel branch).
   *  5. OTHER → stock agent (its OTHER intent asks one clarifying question
   *     and uses one fast-model call — cheaper than a second classifier).
   */
  private async handleVerifiedOwner(
    businessId: string,
    senderPhone: string,
    data: InboundJobPayload,
  ): Promise<void> {
    if (!TEXTUAL_TYPES.has(data.messageType)) {
      // Mirror the tenant worker's graceful fallback for non-text owner messages.
      try {
        const ctx = this.sender.getControlContext();
        await this.sender.sendMessageRateLimited(
          ctx.phoneNumberId,
          senderPhone,
          {
            type: 'text',
            body:
              "I can only read text messages for now. Type your command (e.g. \"sold 3 red shirts\") and I'll handle it.",
          },
          { ctx, useControl: true },
        );
      } catch (err) {
        this.logger.warn(
          `[control] failed to reply to non-text owner msg from ${senderPhone}: ${(err as Error).message}`,
        );
      }
      return;
    }

    const pendingExists =
      (await this.redis.exists(`agent:stock:state:${businessId}`)) > 0;

    // Deterministic slash commands + the capabilities menu — but not while a
    // stock review is mid-flow (then a bare "/…" or greeting should not derail
    // the pending CONFIRM/CANCEL). Tapping a menu row sends its label back, which
    // routes normally (Update my stock → STOCK, Recall a customer → SUPPORT).
    if (!pendingExists) {
      const slash = parseSlashCommand(data.content);
      if (slash && (await this.handleOwnerSlashCommand(slash, businessId, senderPhone))) {
        return;
      }
      if (isOwnerMenuTrigger(data.content)) {
        await this.sendOwnerMenu(businessId, senderPhone);
        return;
      }
    }

    let intent = classifyByKeyword(data.content);
    if (pendingExists) {
      // Don't let a "help" or "support" word in the middle of a CONFIRM/CANCEL
      // reply derail an active review. Stock agent handles all CONFIRM/CANCEL.
      intent = 'STOCK';
    }

    this.logger.log(
      `[control] verified owner business=${businessId} intent=${intent} ` +
        `pending=${pendingExists ? 'yes' : 'no'} msg=${data.messageId}`,
    );

    try {
      let replyBody: string;
      switch (intent) {
        case 'STOCK':
        case 'OTHER':
          // OTHER falls through to the stock agent on purpose — its classifier
          // will produce OTHER + a clarification, which is the right UX
          // (single LLM call, one clarifying question). Once P7 lands, this
          // branch can flip to ask the platform-support agent instead.
          replyBody = await this.stockAgent.handleControlMessage(
            businessId,
            senderPhone,
            data.content,
          );
          break;
        case 'SUPPORT':
          // P7 platform-support agent: FAQ + docs (BM25) + live introspection
          // tools (payment status, inventory count, last order, whatsapp
          // status, account summary) + escalate-to-support email tool.
          replyBody = await this.supportAgent.handleControlMessage(
            businessId,
            data.content,
          );
          break;
      }

      const ctx = this.sender.getControlContext();
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        senderPhone,
        {
          type: 'text',
          body: replyBody,
        },
        { ctx, useControl: true },
      );
    } catch (err) {
      this.logger.error(
        `[control] verified-owner handler failed for ${senderPhone}: ${(err as Error).message}`,
      );
      try {
        const ctx = this.sender.getControlContext();
        await this.sender.sendMessageRateLimited(
          ctx.phoneNumberId,
          senderPhone,
          {
            type: 'text',
            body:
              "Sorry, something went wrong on my side — please try again in a moment.",
          },
          { ctx, useControl: true },
        );
      } catch {
        // Swallow nested send errors; primary error is already logged.
      }
    }
  }
}
