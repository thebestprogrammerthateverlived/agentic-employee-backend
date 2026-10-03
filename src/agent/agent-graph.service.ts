import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { createChatModel, resolveModelId } from '../common/llm.factory';
import { StateGraph, MessagesAnnotation, START, END } from '@langchain/langgraph';
import { SystemMessage, HumanMessage, AIMessage, ToolMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';

import { TakeoverService } from '../conversations/takeover.service';
import {
  INVENTORY_SOURCE,
  InventorySource,
} from '../inventory/interfaces/inventory-source.interface';
import { PaymentService } from '../payment/payment.service';
import { RefundsService } from '../refunds/refunds.service';
import { ShippingService } from '../shipping/shipping.service';
import { PrismaService } from '../common/services/prisma.service';
import { UsageMeteringService } from '../common/services/usage-metering.service';
import { MerchantActionService } from '../merchant/merchant-action.service';
import { buildMerchantTools } from '../merchant/merchant-tools';
import {
  createInventorySearchTool,
  createListProductsTool,
  createCheckStockTool,
} from './tools/inventory.tool';
import { createUpdateCustomerEmailTool } from './tools/customer-info.tool';
import { createGetCustomerOrdersTool } from './tools/customer-orders.tool';
import {
  createPresentationCollector,
  createShowCategoryMenuTool,
  createShowChoicesTool,
  createShowProductCardTool,
  createShowProductCarouselTool,
  createShowProductMenuTool,
  sanitizeAssistantMarkupForLlm,
  stripRichMarkupFromText,
} from './tools/presentation.tool';
import {
  createCreatePaymentLinkTool,
  createVerifyPaymentTool,
} from './tools/payment.tool';
import {
  createCreateShipmentForOrderTool,
  createGetShippingQuotesTool,
  createTrackShipmentTool,
} from './tools/shipping.tool';
import {
  createAnalyzeProofImageTool,
  createProposeRefundTool,
  createRequestProofImageTool,
  createStartRefundTriageTool,
} from './tools/refund.tool';
import { buildSystemPrompt } from './prompts';
import {
  PromptGuardrailsService,
  type BreachVerdict,
} from './security/prompt-guardrails.service';
import type { AgentState } from './agent-state';
import type { AgentReply } from './replies/agent-reply.types';

// Customer asks for a human. Regex is intentionally generous — better to over-
// trigger and pause one extra conversation than miss the explicit ask.
const HUMAN_REQUEST_RE =
  /\b(speak|talk|chat)\b.*\b(human|representative|real person|owner|manager|person|someone)\b|\bi\s+(want|need|wanna|would like)\b.*\b(human|representative|real person|owner|manager|person|someone)\b/i;

// Refund intent — match a refund/complaint verb plus an item/order noun.
const REFUND_RE =
  /\b(refund|money back|return|broken|damaged|wrong|missing|fake|defective)\b/i;
const REFUND_NOUN_RE =
  /\b(order|item|product|cap|shirt|shoe|sneaker|phone|laptop|bag|cloth|dress|food|delivery|package|parcel)\b/i;

@Injectable()
export class AgentGraphService {
  private readonly logger = new Logger(AgentGraphService.name);

  constructor(
    // INVENTORY_SOURCE resolves to InventorySourceRouter (P8) — dispatches per
    // Business.inventoryMode (MANAGED vs EXTERNAL_GOOGLE_SHEETS), so the agent's
    // check_inventory / check_stock tools work for sellers on either source.
    @Inject(INVENTORY_SOURCE) private readonly inventorySource: InventorySource,
    // PaymentService comes from the @Global() PaymentModule — see agent.module.ts
    private readonly payments: PaymentService,
    // ShippingService comes from the @Global() ShippingModule — same pattern.
    private readonly shipping: ShippingService,
    // PrismaService is on the @Global() CommonModule; used to gate shipping
    // tools on Business.shippingEnabled so the LLM only sees them when the
    // seller has opted in.
    private readonly prisma: PrismaService,
    // Prompt-injection / tool-call guardrails (Layer A input sanitize + Layer C
    // tool-call policing). System-prompt hardening (Layer B) lives in prompts.ts.
    private readonly guardrails: PromptGuardrailsService,
    // TakeoverService — for HUMAN_REQUEST pre-detection + refund escalation
    // pause. forwardRef because TakeoverService lives in ConversationsModule
    // which forwardRefs AgentModule for the resume-replay path.
    @Inject(forwardRef(() => TakeoverService))
    private readonly takeover: TakeoverService,
    // RefundsService — used by the refund tools. @Global() RefundsModule means
    // no module import here; the provider is resolved by the DI container.
    private readonly refunds: RefundsService,
    private readonly usageMetering: UsageMeteringService,
    // MerchantActionService — turns whatever a seller connected from their OWN
    // website backend into callable tools. @Global() MerchantModule, same
    // pattern as PaymentService above.
    private readonly merchant: MerchantActionService,
  ) {}

  async run(state: AgentState): Promise<{
    responseText: string;
    responseType: AgentState['responseType'];
    /** Set when a tool call was blocked AND counted as a breach this turn. */
    breach?: BreachVerdict;
    /**
     * Rich replies (product cards, tappable menus, images) the agent chose to
     * emit this turn via the presentation tools. Channel-neutral — the sending
     * edge renders them for WhatsApp or the web. When present the worker sends
     * these INSTEAD of the plain-text reply (the card/menu carries its own
     * body). Empty for a normal text turn.
     */
    richMessages?: AgentReply[];
  }> {
    // Pre-LLM HUMAN_REQUEST intercept. Pause the agent + respond once that the
    // owner is taking over. Saves a Gemini call on every "let me talk to a real
    // person" message and gets the takeover state set before the LLM can swing
    // the conversation back toward a sale.
    if (HUMAN_REQUEST_RE.test(state.currentMessage)) {
      try {
        await this.takeover.pauseConversation(
          state.conversationId,
          'HUMAN_REQUEST',
          'Customer asked to speak with a human',
        );
      } catch (err) {
        this.logger.warn(
          `HUMAN_REQUEST pause failed for ${state.conversationId}: ${(err as Error).message}`,
        );
      }
      return {
        responseText: `I've passed this to ${state.businessName} — they'll get back to you shortly. Anything else I can help with in the meantime?`,
        responseType: 'text',
      };
    }

    // REFUND_REQUEST intent — pause+escalate when the business doesn't refund.
    // Otherwise the LLM tools handle the triage flow (start_refund_triage →
    // request_proof_image → analyze_proof_image → propose_refund).
    let refundCtx: { latestPaidOrderId?: string; refundable: boolean; businessType: string } | null = null;
    if (REFUND_RE.test(state.currentMessage) && REFUND_NOUN_RE.test(state.currentMessage)) {
      refundCtx = await this.resolveRefundContext(state.businessId, state.customerPhone);
    }

    const llm = createChatModel({ temperature: 0.3, maxTokens: 2048 });

    // Which surface the customer is on. Two things make the web different:
    //   1. There is no phone number, and the transaction tools key orders,
    //      shipments and refunds by one. Handing the model a tool it cannot
    //      complete produces confident nonsense, so it doesn't get them.
    //   2. On the web the MERCHANT owns the cart and the checkout (see
    //      docs/web-widget-and-actions-design.md §1.2) — we are answering
    //      questions about their catalogue, not taking the payment.
    //
    // This `if` is the first crack of the per-business tool registry described
    // in §1.4. When that lands, this becomes a capability lookup rather than a
    // channel check — keep it in one place until then.
    const isWeb = state.channel === 'WEB';

    // What THIS business connected from its own website backend. Fetched first
    // because it decides whether our catalogue tools appear at all.
    const merchantTools = await buildMerchantTools(this.merchant, {
      businessId: state.businessId,
      conversationId: state.conversationId,
      // No verified end user yet — the merchant-signed identity session is the
      // next phase. Until then customer-scoped capabilities (orders, cart)
      // refuse and the agent asks the customer to sign in, which is correct
      // behaviour rather than a stub.
      customerRef: undefined,
    });

    /**
     * ONE CATALOGUE PER BUSINESS.
     *
     * If a seller has connected `products.search` on their own site, THEIR
     * catalogue is the source of truth and ours must disappear — owner decision,
     * 2026-08-12: *"I don't think they would have a catalog with us and have
     * another catalog elsewhere, because they will have to be reconciling it in
     * two places."*
     *
     * This is not tidiness. Handing the model two product tools makes it pick
     * one at random: observed in testing, the agent answered "we don't have
     * that" from our catalogue for an item that was sitting in the merchant's
     * API the whole time. A wrong "no" costs a sale and reads as the AI being
     * broken.
     */
    const merchantOwnsCatalogue = merchantTools.some((t) => t.name === 'products_search');

    const tools: StructuredToolInterface[] = [];
    if (!merchantOwnsCatalogue) {
      tools.push(
        createInventorySearchTool(this.inventorySource, state.businessId),
        createListProductsTool(this.inventorySource, state.businessId),
        createCheckStockTool(this.inventorySource, state.businessId),
      );
    }

    if (!isWeb) {
      tools.push(
        createCreatePaymentLinkTool(this.payments, {
          businessId: state.businessId,
          conversationId: state.conversationId,
          customerPhone: state.customerPhone,
          customerName: state.customerName,
        }),
        createVerifyPaymentTool(this.payments, state.businessId),
      );
    }

    // Shipping tools opt-in per tenant — only exposed when the seller has
    // enabled shipping in their dashboard. Cheap point-read; we already round-
    // trip to Postgres for the conversation state anyway.
    const biz = await this.prisma.business.findUnique({
      where: { id: state.businessId },
      select: { shippingEnabled: true },
    });
    const shippingEnabled = !!biz?.shippingEnabled && !isWeb;
    if (shippingEnabled) {
      const shippingCtx = {
        businessId: state.businessId,
        customerPhone: state.customerPhone,
        customerName: state.customerName,
      };
      tools.push(
        createGetShippingQuotesTool(this.shipping, shippingCtx),
        createCreateShipmentForOrderTool(this.shipping, shippingCtx),
        createTrackShipmentTool(this.shipping, shippingCtx),
      );
    }

    // Refund tools — always available on WhatsApp so the agent can triage at any
    // point. Withheld on the web: a refund is against an order we took, and on
    // the web the merchant took the payment, so there is nothing here to refund.
    if (!isWeb) {
      const refundCtxBuild = {
        businessId: state.businessId,
        conversationId: state.conversationId,
        customerPhone: state.customerPhone,
      };
      tools.push(
        createStartRefundTriageTool(this.refunds, refundCtxBuild),
        createRequestProofImageTool(),
        createAnalyzeProofImageTool(this.refunds, refundCtxBuild),
        createProposeRefundTool(this.refunds),
      );

      // Customer info — capture an email post-payment for the receipt PDF.
      tools.push(
        createUpdateCustomerEmailTool(this.prisma, {
          businessId: state.businessId,
        }),
      );

      // Order memory (improvement #1) — let the agent look up the customer's own
      // recent orders instead of asking for an order ID it never issued, and stop
      // re-asking "did you pay?" once an order is already PAID. Keyed by phone,
      // so it can only ever return nothing for a web visitor.
      tools.push(
        createGetCustomerOrdersTool(this.prisma, {
          businessId: state.businessId,
          customerPhone: state.customerPhone,
        }),
      );
    }

    // Presentation tools — let the agent send tappable menus + product photos
    // instead of a plain-text wall. Each pushes a rich AgentReply into this
    // per-turn collector; we read it after the graph run and the worker sends it
    // in place of the text reply. Card/menu content is resolved from the real
    // catalogue (grounding), so the LLM can't invent prices or images.
    const presentation = createPresentationCollector();
    if (!merchantOwnsCatalogue) {
      // These four resolve products from OUR InventorySource, so they'd draw
      // beautiful cards full of the wrong catalogue for a merchant-connected
      // seller. Rich display of a merchant's own products needs the presentation
      // tools to accept records rather than look them up — a real piece of work,
      // deliberately not done here. Until then those sellers get accurate text,
      // which is the right trade: wrong-but-pretty is worse than plain-and-right.
      tools.push(
        createShowCategoryMenuTool(this.inventorySource, state.businessId, presentation),
        createShowProductMenuTool(this.inventorySource, state.businessId, presentation),
        createShowProductCardTool(this.inventorySource, state.businessId, presentation),
        createShowProductCarouselTool(this.inventorySource, state.businessId, presentation),
      );
    }
    // Content-free, so it's safe either way.
    tools.push(createShowChoicesTool(presentation));

    // Whatever THIS business connected from its own website backend
    // (products.search, orders.get, cart.add, support.create…). Empty for every
    // seller who hasn't connected a site, so this is a no-op on the WhatsApp
    // path today. Built above, appended here so tool order stays readable.
    //
    // This is the per-business half of the tool registry: the list above is what
    // OUR platform can do, this is what THIS merchant's system can do. Server to
    // server — nothing here touches the visitor's browser
    // (docs/web-widget-and-actions-design.md §5.0).
    tools.push(...merchantTools);

    const toolsByName: Record<string, StructuredToolInterface> = {};
    for (const t of tools) toolsByName[t.name] = t;

    const llmWithTools = llm.bindTools(tools);

    const systemPrompt = buildSystemPrompt({
      businessName: state.businessName,
      aiTone: state.aiTone,
      aiGreeting: state.aiGreeting,
      faq: state.faq,
      customInstructions: state.customInstructions,
      language: state.language,
      productCategories: state.productCategories,
      shippingEnabled,
      refundContext: refundCtx ?? undefined,
    });

    const historyMessages = state.messages.slice(-20).map((m) => {
      switch (m.role) {
        case 'user':
          // Re-sanitize prior turns when replayed so a poisoned older message
          // can't slip through if we change rule set in a future release.
          return new HumanMessage(
            this.guardrails.sanitizeCustomerMessage(m.content, state.customerPhone),
          );
        case 'assistant':
          // Strip transcript markup ([menu:…]/[photo]/[buttons:…]) so the model
          // doesn't imitate it and type a fake menu instead of calling the tool.
          return new AIMessage(sanitizeAssistantMarkupForLlm(m.content));
        case 'system':
          return new SystemMessage(m.content);
        default:
          return new HumanMessage(m.content);
      }
    });

    const inputMessages = [
      new SystemMessage(systemPrompt),
      ...historyMessages,
      new HumanMessage(
        this.guardrails.sanitizeCustomerMessage(state.currentMessage, state.customerPhone),
      ),
    ];

    const agentNode = async (graphState: typeof MessagesAnnotation.State) => {
      const response = await llmWithTools.invoke(graphState.messages);
      return { messages: [response] };
    };

    const guardrails = this.guardrails;
    const businessId = state.businessId;
    const customerPhone = state.customerPhone;

    // Strongest tool-block breach verdict seen this turn (improvement #4). The
    // orchestrator reads it after run() to warn/silence + alert the owner, the
    // same way it handles inbound-injection breaches.
    let toolBreach: BreachVerdict | undefined;
    const recordToolBreach = (v?: BreachVerdict) => {
      if (!v?.breached) return;
      // Keep the most severe (silence > warn > none); prefer one that notifies.
      const rank = { none: 0, warn: 1, silence: 2 } as const;
      if (
        !toolBreach ||
        rank[v.action] > rank[toolBreach.action] ||
        (v.notifyOwner && !toolBreach.notifyOwner)
      ) {
        toolBreach = v;
      }
    };

    const toolNode = async (graphState: typeof MessagesAnnotation.State) => {
      const lastMessage = graphState.messages[graphState.messages.length - 1] as AIMessage;
      const results: ToolMessage[] = [];
      for (const toolCall of lastMessage.tool_calls ?? []) {
        const t = toolsByName[toolCall.name];
        if (!t) {
          results.push(new ToolMessage({
            tool_call_id: toolCall.id!,
            content: `Tool ${toolCall.name} not found`,
          }));
          continue;
        }

        // Layer C — policy gate. Catches LLM tool calls that would (a) charge
        // a nonsense amount or (b) reference SKUs/products not in this tenant's
        // catalog. Blocked → synthetic error string so the agent can recover.
        const verdict = await guardrails.validateToolCall(
          toolCall.name,
          toolCall.args,
          businessId,
          customerPhone,
        );
        if (!verdict.allowed) {
          recordToolBreach(verdict.breach);
          results.push(new ToolMessage({
            tool_call_id: toolCall.id!,
            content: `Tool blocked by safety policy: ${verdict.reason ?? 'not allowed'}`,
          }));
          continue;
        }

        try {
          const observation = await t.invoke(toolCall.args);
          results.push(new ToolMessage({
            tool_call_id: toolCall.id!,
            content: typeof observation === 'string' ? observation : JSON.stringify(observation),
          }));
        } catch (err) {
          results.push(new ToolMessage({
            tool_call_id: toolCall.id!,
            content: `Tool error: ${(err as Error).message}`,
          }));
        }
      }
      return { messages: results };
    };

    const shouldContinue = (graphState: typeof MessagesAnnotation.State) => {
      const lastMessage = graphState.messages[graphState.messages.length - 1];
      if (lastMessage instanceof AIMessage && lastMessage.tool_calls?.length) {
        return 'tools';
      }
      return END;
    };

    const graph = new StateGraph(MessagesAnnotation)
      .addNode('agent', agentNode)
      .addNode('tools', toolNode)
      .addEdge(START, 'agent')
      .addConditionalEdges('agent', shouldContinue, ['tools', END])
      .addEdge('tools', 'agent')
      .compile();

    const result = await graph.invoke({ messages: inputMessages });

    // Meter token usage from all AI responses in this graph run.
    this.meterGraphUsage(result.messages, state.businessId, 'agent');

    const lastMsg = result.messages[result.messages.length - 1];
    // Strip any transcript markup the model may have typed (belt-and-suspenders
    // with the history sanitiser + prompt rule) so the customer never sees it.
    let responseText = stripRichMarkupFromText(this.extractText(lastMsg.content));
    const richMessages = presentation.messages;

    // Empty final text is EXPECTED when the agent chose to answer with a rich
    // message (product card / tappable menu) — the presentation tool instructs
    // it to keep the text reply empty so the customer doesn't get a duplicate.
    // Only fall back to the "didn't catch that" line when there is genuinely
    // nothing to send (no text AND no rich message).
    if (!responseText.trim() && richMessages.length === 0) {
      const aiMsg = lastMsg as AIMessage;
      this.logger.warn(
        `Empty agent text for ${state.customerPhone}; content=${JSON.stringify(lastMsg.content)?.slice(0, 200)} tool_calls=${JSON.stringify(aiMsg.tool_calls ?? [])?.slice(0, 200)}`,
      );
      responseText =
        "Sorry, I didn't quite catch that — could you tell me again which item and how many you'd like?";
    }

    this.logger.debug(
      `Agent response for ${state.customerPhone}: ${responseText.slice(0, 100)}...` +
        (richMessages.length ? ` [+${richMessages.length} rich message(s)]` : ''),
    );

    return { responseText, responseType: 'text', breach: toolBreach, richMessages };
  }

  /**
   * Pull plain text out of a LangChain message `content`, which Gemini may hand
   * back as a string OR an array of content blocks ({ type:'text', text } etc.).
   * Returns '' when there's no text (caller decides the fallback).
   */
  private extractText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) =>
          typeof part === 'string' ? part : ((part as { text?: string })?.text ?? ''),
        )
        .join('')
        .trim();
    }
    return '';
  }

  /**
   * Resolve refund-route context for a customer's "I want a refund" message:
   *  - latest PAID order in the last 30 days for this customer phone,
   *  - whether the business is SERVICES (refunds off by default), and
   *  - whether the item is refundable.
   */
  private async resolveRefundContext(
    businessId: string,
    customerPhone: string,
  ): Promise<{ latestPaidOrderId?: string; refundable: boolean; businessType: string }> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { businessType: true },
    });
    const businessType = biz?.businessType ?? 'PRODUCTS';

    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const order = await this.prisma.order.findFirst({
      where: {
        businessId,
        customerPhone,
        paymentStatus: 'PAID',
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      include: { items: true },
    });
    if (!order) {
      return { refundable: businessType !== 'SERVICES', businessType };
    }

    const productIds = order.items.map((i) => i.productId);
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, businessId },
      select: { id: true, refundable: true },
    });
    const allNonRefundable =
      products.length > 0 && products.every((p) => p.refundable === false);
    const refundable = businessType === 'SERVICES' ? !allNonRefundable : !allNonRefundable;

    return { latestPaidOrderId: order.id, refundable, businessType };
  }

  /**
   * Extract token usage from all AIMessages in a graph run and record to the
   * metering service. LangChain Bedrock puts `usage_metadata` on each AIMessage.
   */
  private meterGraphUsage(
    messages: unknown[],
    businessId: string,
    caller: string,
  ): void {
    let totalInput = 0;
    let totalOutput = 0;

    for (const msg of messages) {
      if (msg instanceof AIMessage) {
        const meta = (msg as AIMessage & { usage_metadata?: { input_tokens?: number; output_tokens?: number } }).usage_metadata;
        if (meta) {
          totalInput += meta.input_tokens ?? 0;
          totalOutput += meta.output_tokens ?? 0;
        }
      }
    }

    if (totalInput === 0 && totalOutput === 0) return;

    // Fire-and-forget — metering must never block the response.
    this.usageMetering
      .record({
        businessId,
        model: resolveModelId(),
        caller,
        inputTokens: totalInput,
        outputTokens: totalOutput,
      })
      .catch(() => {});
  }
}
