import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import {
  INVENTORY_SOURCE,
  InventorySource,
} from '../inventory/interfaces/inventory-source.interface';
import { TakeoverService } from '../conversations/takeover.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  NotificationChannel,
  NotificationType,
} from '../notifications/dto/notification-type.enum';
import { AgentGraphService } from './agent-graph.service';
import { PromptGuardrailsService } from './security/prompt-guardrails.service';
import type { AgentState } from './agent-state';
import { createInitialState } from './agent-state';
import type { ConversationChannel } from '../generated/prisma/enums';
import type { AgentReply } from './replies/agent-reply.types';
import { richMemoryNote } from './replies/agent-reply.types';
import {
  buildCategoryMenuMessage,
  buildProductMenuMessage,
} from './tools/presentation.tool';
import {
  parseSlashCommand,
  type ParsedSlashCommand,
} from '../whatsapp/slash-commands';
import { PaymentService } from '../payment/payment.service';
import { MeteringService } from '../billing/services/metering.service';
import {
  buildConfirmationCard,
  CHECKOUT_TTL_SECONDS,
  classifyCheckoutReply,
  formatMoney,
  pendingCheckoutKey,
  type PendingCheckout,
} from '../catalog/checkout-state';

/** MVP currency formatter (NGN) — mirrors formatNaira used elsewhere. */
function formatNaira(amount: number | string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  return `₦${n.toLocaleString('en-NG')}`;
}

interface SlashResult {
  responseText: string;
  responseType: AgentState['responseType'];
  richMessages?: AgentReply[];
}

const STATE_TTL = 86400; // 24 hours

function phoneHint(phone: string): string {
  return phone.length <= 4 ? phone : `***${phone.slice(-4)}`;
}

@Injectable()
export class AgentOrchestratorService {
  private readonly logger = new Logger(AgentOrchestratorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly graph: AgentGraphService,
    // INVENTORY_SOURCE resolves to InventorySourceRouter — it dispatches per
    // Business.inventoryMode (MANAGED vs EXTERNAL_GOOGLE_SHEETS) so the agent
    // works for sellers on either source. P5 used to inject ManagedInventorySource
    // directly; P8 made the source pluggable.
    @Inject(INVENTORY_SOURCE) private readonly inventorySource: InventorySource,
    // forwardRef — TakeoverService lives in ConversationsModule, which already
    // forwardRefs AgentModule for the resume-replay path. Bidirectional cycle.
    @Inject(forwardRef(() => TakeoverService))
    private readonly takeover: TakeoverService,
    // Breach escalation (improvement #4) — per-customer injection counter +
    // verdict. Same module provider, no import needed.
    private readonly guardrails: PromptGuardrailsService,
    // NotificationsService comes from the @Global() NotificationsModule — used
    // to alert the owner once when a customer is silenced for persistent abuse.
    private readonly notifications: NotificationsService,
    // PaymentModule is @Global — inject the service without importing the module
    // (same pattern AgentGraphService uses for the payment tools). Turns a
    // confirmed native-cart checkout into a Flutterwave split payment link.
    private readonly payment: PaymentService,
    // MeteringService from BillingModule — records AI_ASSISTANT usage for billing
    private readonly metering: MeteringService,
  ) {}

  async processMessage(params: {
    businessId: string;
    /**
     * Surface this turn arrived on. Required rather than defaulted to WHATSAPP:
     * a silently-defaulted channel would key web conversations into the WhatsApp
     * namespace and cross two customers' state together.
     */
    channel: ConversationChannel;
    /** Channel-neutral identity — phone for WHATSAPP, visitor/user id for WEB. */
    customerRef: string;
    /** WhatsApp-only. Phone-shaped tools (payment, orders, refunds) need it. */
    customerPhone: string;
    conversationId: string;
    messageContent: string;
    messageType: string;
    /** Per-number config from the tenant resolver (Stage 4). When set, these
     *  override Business-level aiTone/aiGreeting/customInstructions/language. */
    phoneConfig?: {
      language: string;
      greeting: string | null;
      tone: string | null;
      customInstructions: string | null;
    };
  }): Promise<{
    responseText: string;
    responseType: AgentState['responseType'];
    /** Rich replies (cards/menus/images) to send instead of plain text. The
     * sending edge renders these for whichever channel this turn is on. */
    richMessages?: AgentReply[];
  }> {
    const { businessId, channel, customerRef, customerPhone, conversationId, messageContent, messageType, phoneConfig } =
      params;

    const business = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        businessName: true,
        aiTone: true,
        aiGreeting: true,
        faq: true,
        customInstructions: true,
        isLive: true,
        servicesPausedAt: true,
      },
    });

    // Per-number overrides (Stage 4): PhoneNumber config wins when set, else
    // falls back to the Business-level value. `language` defaults to "auto".
    const effectiveTone = phoneConfig?.tone ?? business.aiTone;
    const effectiveGreeting = phoneConfig?.greeting ?? business.aiGreeting;
    const effectiveCustomInstructions = phoneConfig?.customInstructions ?? business.customInstructions;
    const effectiveLanguage = phoneConfig?.language ?? 'auto';

    if (!business.isLive) {
      return {
        responseText: "This store isn't taking orders yet. Please check back later!",
        responseType: 'text',
      };
    }

    // Services paused (dunning — card charge failures). Agent is offline until
    // the owner resolves the billing issue.
    if (business.servicesPausedAt) {
      return {
        responseText:
          "We're experiencing a billing issue with this business. The store owner has been notified. Please try again later.",
        responseType: 'text',
      };
    }

    // Takeover gate — if the agent is paused, queue the customer message and
    // return a SILENT response so the worker doesn't send anything. The owner
    // handles the customer manually; the agent is dormant until resume.
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { agentPaused: true },
    });
    if (conversation?.agentPaused) {
      await this.takeover.recordCustomerMessageWhilePaused(conversationId, {
        content: messageContent,
        messageType,
      });
      return { responseText: '', responseType: 'text' };
    }

    // Native-cart checkout follow-up — if a confirmation/address step is pending
    // for this customer, handle it deterministically (before the LLM): capture the
    // delivery address, or turn "Confirm & pay" into a Flutterwave payment link.
    const pendingReply = await this.handlePendingCheckout({
      businessId,
      customerPhone,
      conversationId,
      messageContent,
    });
    if (pendingReply) return pendingReply;

    // Breach escalation (improvement #4) — count detected prompt-injection /
    // secret-probe attempts per customer. After WARN → one final warning;
    // after STOP → go silent for the cooldown AND alert the owner once.
    //
    // Counted against `customerRef`, not `customerPhone`. On WhatsApp these are
    // the same string so nothing changes there; on the web there is no phone, so
    // keying on it would collapse every visitor onto one shared counter and let
    // a single abuser silence the agent for the whole site.
    const breach = await this.guardrails.recordBreachAttempt(
      messageContent,
      businessId,
      customerRef,
    );
    if (breach.action === 'warn') {
      return {
        responseText:
          "I'm here to help you shop — but I can't help with that kind of request. " +
          "If it continues I won't be able to keep replying. What product can I help you find?",
        responseType: 'text',
      };
    }
    if (breach.action === 'silence') {
      if (breach.notifyOwner) {
        await this.alertOwnerSecurity(
          businessId,
          customerRef,
          breach.count,
          this.guardrails.injectionPatterns(messageContent).join(', ') || undefined,
        );
      }
      // Empty response → worker sends nothing (same contract as the pause gate).
      return { responseText: '', responseType: 'text' };
    }

    // Deterministic slash commands (/menu, /track, /pay, /help, /human) — handled
    // before the LLM so they're instant and predictable. Unknown commands fall
    // through to the normal agent.
    const slash = parseSlashCommand(messageContent);
    if (slash) {
      const handled = await this.handleCustomerSlashCommand(slash, {
        businessId,
        customerPhone,
        conversationId,
        businessName: business.businessName,
      });
      if (handled) return handled;
    }

    const categories = await this.inventorySource.getCategories(businessId);

    // Deterministic category browse: when the customer's message is exactly a
    // category name (they tapped a category row, or typed "Footwear"), show that
    // category's products as a REAL carousel (if ≥2 have images) or menu — don't
    // rely on the LLM to call show_product_carousel (Haiku sometimes types the list
    // as text instead). This makes the core browse path reliable.
    const catMatch = categories.find(
      (c) => c.trim().toLowerCase() === messageContent.trim().toLowerCase(),
    );
    if (catMatch) {
      const all = await this.inventorySource.listAll(businessId);
      const inCat = all.filter(
        (p) => (p.category ?? '').toLowerCase() === catMatch.toLowerCase(),
      );
      // Check how many products have valid image URLs
      const withImages = inCat.filter(
        (p) => p.imageUrl && /^https?:\/\//i.test(p.imageUrl),
      );
      // If ≥2 have images, build a carousel (more engaging); else fall back to
      // the text menu
      if (withImages.length >= 2) {
        const cards = withImages.slice(0, 10).map((p) => ({
          imageUrl: p.imageUrl!,
          bodyText: `${p.name}\n${formatNaira(p.price)}`,
          buttons: [
            { id: `buy:${p.id}`, title: 'Buy now' },
            { id: `info:${p.id}`, title: 'More info' },
          ],
        }));
        return {
          responseText: '',
          responseType: 'text',
          richMessages: [
            {
              type: 'carousel',
              bodyText: `Here's our ${catMatch.toLowerCase()} — swipe to browse 👇`,
              cards,
            },
          ],
        };
      }
      // <2 images → text menu
      const menu = buildProductMenuMessage(inCat, {
        intro: `Here's our ${catMatch.toLowerCase()} — tap one to see it 👇`,
        footer:
          inCat.length > 10
            ? `Showing 10 of ${inCat.length} — ask for a brand or budget`
            : undefined,
      });
      if (menu) {
        return { responseText: '', responseType: 'text', richMessages: [menu] };
      }
    }

    let state = await this.loadState(businessId, channel, customerRef);

    if (!state) {
      state = createInitialState({
        businessId,
        channel,
        customerRef,
        customerPhone,
        conversationId,
        currentMessage: messageContent,
        messageType,
        businessName: business.businessName,
        aiTone: effectiveTone,
        aiGreeting: effectiveGreeting ?? undefined,
        faq: business.faq as Record<string, string> | undefined,
        customInstructions: effectiveCustomInstructions ?? undefined,
        language: effectiveLanguage,
        productCategories: categories,
      });

      // Load recent message history from Postgres
      const recentMessages = await this.prisma.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { role: true, content: true },
      });
      state.messages = recentMessages.reverse().map((m) => ({
        role: m.role.toLowerCase() as 'user' | 'assistant' | 'system' | 'tool',
        content: m.content,
      }));
    } else {
      state.currentMessage = messageContent;
      state.messageType = messageType;
      // Re-assert identity on the warm path. Redis state predating the channel
      // refactor can't be read back (the key format changed), but a state written
      // by an older running instance mid-deploy could still land here without
      // these fields — and an undefined channel would break rendering downstream.
      state.channel = channel;
      state.customerRef = customerRef;
      state.productCategories = categories;
      state.businessName = business.businessName;
      state.aiTone = effectiveTone;
      state.customInstructions = effectiveCustomInstructions ?? undefined;
      state.language = effectiveLanguage;
    }

    state.turnCount += 1;

    const result = await this.graph.run(state);

    // Record AI_ASSISTANT usage for billing (fire-and-forget)
    if (result.responseText || result.richMessages?.length) {
      this.metering.recordUsage({
        businessId,
        serviceKey: 'AI_ASSISTANT',
        metadata: { conversationId },
        dedupKey: `ai_${conversationId}_${state.turnCount}`,
      }).catch(() => {});
    }

    // Tool-exfil breach escalation (improvement #4) — a customer who steers the
    // LLM into a blocked tool call (rather than tripping an inbound regex) still
    // escalates on the SAME counter. The verdict comes back from the graph; we
    // apply the identical warn → silence + SECURITY_ALERT behaviour here.
    const toolBreach = result.breach;
    if (toolBreach?.breached && toolBreach.action !== 'none') {
      if (toolBreach.notifyOwner) {
        await this.alertOwnerSecurity(
          businessId,
          customerPhone,
          toolBreach.count,
          'tool_call_blocked',
        );
      }
      const responseText =
        toolBreach.action === 'warn'
          ? "I can only help you order items from this store at their listed prices. " +
            "If this continues I won't be able to keep replying. What product can I help you find?"
          : '';
      // Persist the customer's turn so the counter context survives, but don't
      // store a misleading assistant reply when silenced.
      state.messages.push({ role: 'user', content: messageContent });
      if (responseText) {
        state.messages.push({ role: 'assistant', content: responseText });
      }
      if (state.messages.length > 20) {
        state.messages = state.messages.slice(-20);
      }
      state.responseText = responseText;
      state.responseType = 'text';
      await this.saveState(businessId, channel, customerRef, state);
      return { responseText, responseType: 'text' };
    }

    // Update state with the new exchange. Record what the customer ACTUALLY saw
    // into the agent's own memory so the next turn knows (and doesn't re-list
    // options it already showed). The worker sends the first rich message when
    // present (dropping any trailing text), so memory mirrors exactly that.
    const richMessages = result.richMessages ?? [];
    // Itemless note (no product names) so the model has nothing to copy — it was
    // parroting the described menu back as text. The DB still gets the full
    // markup via the worker (describeRichMessage) for the owner's chat view.
    const assistantMemory =
      richMessages.length > 0
        ? richMemoryNote(richMessages[0])
        : result.responseText;
    state.messages.push({ role: 'user', content: messageContent });
    if (assistantMemory) {
      state.messages.push({ role: 'assistant', content: assistantMemory });
    }
    state.responseText = result.responseText;
    state.responseType = result.responseType;

    // Trim to last 20 messages
    if (state.messages.length > 20) {
      state.messages = state.messages.slice(-20);
    }

    await this.saveState(businessId, channel, customerRef, state);

    return {
      responseText: result.responseText,
      responseType: result.responseType,
      richMessages,
    };
  }

  /**
   * Native-cart checkout follow-up. Reads the Redis pending-checkout state set by
   * the OrderCheckoutWorker and handles the customer's reply deterministically
   * (before the LLM): AWAITING_ADDRESS captures the delivery address then shows
   * the confirmation card; AWAITING_CONFIRM turns "Confirm & pay" into a payment
   * link or "Keep shopping" into a graceful exit. Returns null (fall through to
   * the agent) when there's no pending checkout or the customer asked something
   * unrelated while a card is up.
   */
  private async handlePendingCheckout(params: {
    businessId: string;
    customerPhone: string;
    conversationId: string;
    messageContent: string;
  }): Promise<SlashResult | null> {
    const { businessId, customerPhone, messageContent } = params;
    const key = pendingCheckoutKey(businessId, customerPhone);
    const raw = await this.redis.get(key);
    if (!raw) return null;

    let pending: PendingCheckout;
    try {
      pending = JSON.parse(raw) as PendingCheckout;
    } catch {
      await this.redis.del(key);
      return null;
    }

    const kind = classifyCheckoutReply(messageContent);

    if (pending.stage === 'AWAITING_ADDRESS') {
      if (kind === 'cancel') {
        await this.redis.del(key);
        return {
          responseText:
            "No problem — I've held your cart. Send it again whenever you're ready, or ask me anything! 🛍️",
          responseType: 'text',
        };
      }
      const address = messageContent.trim();
      if (address.length < 5) {
        return {
          responseText:
            'Please reply with your full delivery address (street, area, city) so we can deliver your order.',
          responseType: 'text',
        };
      }
      pending.deliveryAddress = address;
      pending.stage = 'AWAITING_CONFIRM';
      await this.redis.set(key, JSON.stringify(pending), 'EX', CHECKOUT_TTL_SECONDS);
      return {
        responseText: '',
        responseType: 'text',
        richMessages: [buildConfirmationCard(pending)],
      };
    }

    // AWAITING_CONFIRM
    if (kind === 'confirm') {
      return this.confirmCheckout(businessId, customerPhone, key, pending);
    }
    if (kind === 'cancel') {
      await this.redis.del(key);
      return {
        responseText:
          "Okay! Your cart's saved — keep browsing and send it again whenever you're ready. 🛍️",
        responseType: 'text',
      };
    }
    // 'other' — let the normal agent answer the customer's question; keep the
    // pending card active so they can still tap Confirm & pay.
    return null;
  }

  /** Turn a confirmed pending checkout into a Flutterwave split payment link. */
  private async confirmCheckout(
    businessId: string,
    customerPhone: string,
    key: string,
    pending: PendingCheckout,
  ): Promise<SlashResult> {
    try {
      const result = await this.payment.createOrderPaymentLink({
        businessId,
        conversationId: pending.conversationId,
        customerPhone,
        customerName: pending.customerName,
        deliveryAddress: pending.deliveryAddress,
        items: pending.items.map((it) => ({
          productId: it.productId,
          quantity: it.quantity,
        })),
      });
      await this.redis.del(key);
      const total = formatMoney(pending.subtotal, pending.currency);
      return {
        responseText: '',
        responseType: 'text',
        richMessages: [
          {
            type: 'link',
            body: `Perfect! Here's your secure payment link for *${total}*. Tap below to pay — your order is confirmed the moment payment completes. 🔒`,
            buttonText: 'Pay now',
            url: result.checkoutUrl,
          },
        ],
      };
    } catch (err) {
      this.logger.error(
        `[checkout ${businessId}] payment link failed: ${(err as Error).message}`,
      );
      return {
        responseText:
          "Sorry — I couldn't create your payment link just now. Please try again in a moment, or type /human to reach the owner.",
        responseType: 'text',
      };
    }
  }

  /**
   * Deterministic handling of customer slash commands. Returns the reply to send
   * (bypassing the LLM) for a known command, or null to fall through to the
   * agent. All lookups are grounded (real orders / categories) — no invention.
   */
  private async handleCustomerSlashCommand(
    slash: ParsedSlashCommand,
    ctx: {
      businessId: string;
      customerPhone: string;
      conversationId: string;
      businessName: string;
    },
  ): Promise<SlashResult | null> {
    const { businessId, customerPhone, conversationId, businessName } = ctx;
    switch (slash.command) {
      case 'menu':
      case 'start':
      case 'browse':
      case 'products': {
        const categories = await this.inventorySource.getCategories(businessId);
        const msg = buildCategoryMenuMessage(
          categories,
          `Welcome to ${businessName}! What are you shopping for? 🛍️`,
        );
        if (!msg) {
          return {
            responseText: `Welcome to ${businessName}! Tell me what you're looking for and I'll help you find it.`,
            responseType: 'text',
          };
        }
        return { responseText: '', responseType: 'text', richMessages: [msg] };
      }

      case 'track':
      case 'order':
      case 'orders': {
        const order = await this.prisma.order.findFirst({
          where: { businessId, customerPhone },
          orderBy: { createdAt: 'desc' },
          include: { items: { select: { productName: true, quantity: true } } },
        });
        if (!order) {
          return {
            responseText:
              "You don't have any orders with us yet. Type /menu to start shopping!",
            responseType: 'text',
          };
        }
        const items = order.items
          .map((i) => `${i.quantity}× ${i.productName}`)
          .join(', ');
        return {
          responseText:
            `Your latest order: ${items} — ${formatNaira(order.totalAmount.toString())}.\n` +
            `Payment: ${order.paymentStatus.toLowerCase()} · Status: ${order.orderStatus.toLowerCase()}.`,
          responseType: 'text',
        };
      }

      case 'pay':
      case 'payment': {
        const order = await this.prisma.order.findFirst({
          where: { businessId, customerPhone, paymentStatus: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          include: {
            items: { select: { productName: true, quantity: true } },
            payment: { select: { checkoutUrl: true } },
          },
        });
        if (!order?.payment?.checkoutUrl) {
          return {
            responseText:
              "You don't have a pending payment right now. Type /menu to shop, and I'll set up checkout when you're ready.",
            responseType: 'text',
          };
        }
        const items = order.items
          .map((i) => `${i.quantity}× ${i.productName}`)
          .join(', ');
        return {
          responseText:
            `Here's your payment link for ${items} (${formatNaira(order.totalAmount.toString())}):\n` +
            `${order.payment.checkoutUrl}\n\nTap it to pay, then let me know and I'll confirm your order.`,
          responseType: 'text',
        };
      }

      case 'human':
      case 'agent':
      case 'person':
      case 'staff':
      case 'support': {
        try {
          await this.takeover.pauseConversation(
            conversationId,
            'HUMAN_REQUEST',
            'Customer used /human slash command',
          );
        } catch (err) {
          this.logger.warn(
            `slash /human pause failed for ${conversationId}: ${(err as Error).message}`,
          );
        }
        return {
          responseText: `I've let ${businessName} know you'd like to talk to a person — they'll jump in shortly. Anything else in the meantime?`,
          responseType: 'text',
        };
      }

      case 'help':
      case 'commands': {
        return {
          responseText: [
            "Here's what I can do:",
            '/menu — browse what we sell',
            '/track — check your order',
            '/pay — get your payment link',
            '/human — talk to a person',
            '',
            "Or just tell me what you're looking for!",
          ].join('\n'),
          responseType: 'text',
        };
      }

      default:
        // Unknown command → let the normal agent handle it (the customer may
        // have typed their own "/…" text).
        return null;
    }
  }

  /**
   * Fire-and-forget owner SECURITY_ALERT (improvement #4). Never let a
   * notification failure crash the inbound pipeline — the customer stays
   * silenced regardless. Shared by the inbound-injection and tool-exfil paths.
   */
  private async alertOwnerSecurity(
    businessId: string,
    customerPhone: string,
    attempts: number,
    detail?: string,
  ): Promise<void> {
    try {
      await this.notifications.send(
        businessId,
        NotificationType.SECURITY_ALERT,
        NotificationChannel.EMAIL,
        {
          customerPhoneHint: phoneHint(customerPhone),
          attempts,
          detail: detail || undefined,
          dashboardUrl: undefined,
        },
      );
    } catch (err) {
      this.logger.error(
        `SECURITY_ALERT notify failed for business=${businessId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Redis key for a conversation's agent state.
   *
   * The channel segment is what stops a web visitor whose id happens to look
   * like a phone number from colliding with a real WhatsApp customer.
   *
   * NOTE: this format changed when the web channel was added (it used to be
   * `agent:{businessId}:{phone}`). Old keys are simply not found, and
   * `processMessage` reconstructs state from Postgres on a miss — so the only
   * effect of the cutover is one turn of rebuilt context for anyone mid-chat.
   * Nothing is lost. Old keys expire on their own 24h TTL.
   */
  private stateKey(businessId: string, channel: ConversationChannel, customerRef: string): string {
    return `agent:${businessId}:${channel}:${customerRef}`;
  }

  private async loadState(
    businessId: string,
    channel: ConversationChannel,
    customerRef: string,
  ): Promise<AgentState | null> {
    const key = this.stateKey(businessId, channel, customerRef);
    const raw = await this.redis.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as AgentState;
    } catch {
      this.logger.warn(`Corrupted agent state for ${key}, will reconstruct from DB`);
      return null;
    }
  }

  private async saveState(
    businessId: string,
    channel: ConversationChannel,
    customerRef: string,
    state: AgentState,
  ): Promise<void> {
    const key = this.stateKey(businessId, channel, customerRef);
    await this.redis.set(key, JSON.stringify(state), 'EX', STATE_TTL);
  }
}
