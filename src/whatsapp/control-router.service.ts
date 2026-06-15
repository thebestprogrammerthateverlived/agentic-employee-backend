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
import { WhatsappSenderService } from './whatsapp-sender.service';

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
];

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
    if (data.messageType === 'text') {
      const hasPending = await this.prisma.conversation.findFirst({
        where: {
          businessId: business.id,
          agentPaused: true,
          resumeRequestedAt: { not: null },
        },
        select: { id: true },
      });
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

    try {
      const ctx = this.sender.getControlContext();
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        phone,
        {
          type: 'text',
          body:
            'This number is reserved for registered business owners on AgentEmployee. ' +
            'Visit https://agentemployee.oluwapelumiojutawo.workers.dev to sign up.',
        },
        { ctx, useControl: true },
      );
      this.logger.log(`[control] sent one-time reply to stranger ${phone}`);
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
    if (data.messageType !== 'text') {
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
