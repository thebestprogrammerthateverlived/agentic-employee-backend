import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createChatModel } from '../../common/llm.factory';
import {
  StateGraph,
  MessagesAnnotation,
  START,
  END,
} from '@langchain/langgraph';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';

import type { EnvConfig } from '../../common/config/env.config';
import { EmailService } from '../../common/services/email.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  INVENTORY_SOURCE,
  InventorySource,
} from '../../inventory/interfaces/inventory-source.interface';
import { PaymentAccountService } from '../../payment/payment-account.service';
import { WhatsappStatusService } from '../../whatsapp/whatsapp-status.service';
import { DocsIndexService } from './docs-index.service';
import { FaqIndexService } from './faq-index.service';
import {
  buildSupportSystemPrompt,
  SUPPORT_TOPIC_CLASSIFIER_PROMPT,
  wrapOwnerMessage,
} from './support-agent.prompts';
import {
  createEscalateToSupportTool,
  escalateToSupport,
} from './tools/escalation.tool';
import {
  createGetAccountSummaryTool,
  createGetInventoryCountTool,
  createGetLastOrderTool,
  createGetPaymentStatusTool,
  createGetWhatsappStatusTool,
} from './tools/account-tools';
import {
  createFindCustomerTool,
  createGetCustomerRecallTool,
} from './tools/recall-tools';
import type { ConversationTurn } from './support-agent.service';

export type SupportTopic = 'SUPPORT' | 'OUT_OF_SCOPE' | 'NEEDS_ESCALATION';

export interface SupportAgentRunInput {
  businessId: string;
  businessName: string;
  ownerName: string;
  message: string;
  recentTurns: readonly ConversationTurn[];
}

export interface SupportAgentRunOutput {
  reply: string;
  topic: SupportTopic;
  toolCallsMade: number;
  escalated: boolean;
}

const MAX_TOOL_CALLS = 4;

@Injectable()
export class SupportAgentGraphService {
  private readonly logger = new Logger(SupportAgentGraphService.name);

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly email: EmailService,
    // PaymentAccountService is from the @Global() PaymentModule — same trick
    // the customer agent uses to avoid the AgentModule → PaymentModule cycle.
    @Inject(forwardRef(() => PaymentAccountService))
    private readonly payments: PaymentAccountService,
    @Inject(INVENTORY_SOURCE) private readonly inventory: InventorySource,
    private readonly whatsapp: WhatsappStatusService,
    private readonly faq: FaqIndexService,
    private readonly docs: DocsIndexService,
    // Routes a SUPPORT_ESCALATION owner notification alongside the operator
    // email so the seller sees in their dashboard that their request was logged.
    private readonly notifications: NotificationsService,
  ) {}

  // ---------------------------------------------------------------------------
  // classify_topic — runs on fast model. Cheap, just labels the message.
  // ---------------------------------------------------------------------------
  async classifyTopic(message: string): Promise<SupportTopic> {
    if (!process.env.AWS_BEARER_TOKEN_BEDROCK) return 'SUPPORT'; // fail-open to the support path

    const llm = createChatModel({ temperature: 0, maxTokens: 16 });

    try {
      const out = await llm.invoke([
        new SystemMessage(SUPPORT_TOPIC_CLASSIFIER_PROMPT),
        new HumanMessage(message),
      ]);
      const raw = typeof out.content === 'string' ? out.content : JSON.stringify(out.content);
      const norm = raw.trim().toUpperCase();
      if (norm.includes('NEEDS_ESCALATION') || norm.includes('ESCALATION')) {
        return 'NEEDS_ESCALATION';
      }
      if (norm.includes('OUT_OF_SCOPE') || norm.includes('SCOPE')) {
        return 'OUT_OF_SCOPE';
      }
      return 'SUPPORT';
    } catch (err) {
      this.logger.warn(`Support topic classify failed: ${(err as Error).message}`);
      return 'SUPPORT';
    }
  }

  // ---------------------------------------------------------------------------
  // run — full LangGraph ReAct loop
  // ---------------------------------------------------------------------------
  async run(input: SupportAgentRunInput): Promise<SupportAgentRunOutput> {
    const topic = await this.classifyTopic(input.message);

    if (topic === 'OUT_OF_SCOPE') {
      return {
        reply: 'I can help with AgentEmployee accounts, inventory, orders, payments, and customer records. What do you need help with?',
        topic,
        toolCallsMade: 0,
        escalated: false,
      };
    }

    // Retrieve in parallel.
    const [faqMatches, docChunks] = await Promise.all([
      Promise.resolve(this.faq.search(input.message, 3)),
      Promise.resolve(this.docs.search(input.message, 3)),
    ]);

    if (!process.env.AWS_BEARER_TOKEN_BEDROCK) {
      // Fallback: if no Bedrock token, return the top FAQ answer if any,
      // otherwise punt to escalation copy.
      const reply =
        faqMatches[0]?.entry.answer ??
        'Sorry — I need our team to look at this. Reply NO to talk to a human.';
      return { reply, topic, toolCallsMade: 0, escalated: false };
    }

    const llm = createChatModel({ temperature: 0.3, maxTokens: 2048 });

    const deps = {
      prisma: this.prisma,
      payments: this.payments,
      inventory: this.inventory,
      whatsapp: this.whatsapp,
    };
    const escalationDeps = {
      prisma: this.prisma,
      redis: this.redis,
      email: this.email,
      notifications: this.notifications,
      frontendUrl: this.config.get('FRONTEND_URL', { infer: true }) ?? '',
    };
    const escalationCtx = {
      businessId: input.businessId,
      recentTurns: input.recentTurns,
    };

    const tools: StructuredToolInterface[] = [
      createGetAccountSummaryTool(deps, input.businessId),
      createGetPaymentStatusTool(deps, input.businessId),
      createGetInventoryCountTool(deps, input.businessId),
      createGetLastOrderTool(deps, input.businessId),
      createGetWhatsappStatusTool(deps, input.businessId),
      // Customer recall (grounded, businessId-bound) — "remember this customer?"
      createFindCustomerTool(this.prisma, input.businessId),
      createGetCustomerRecallTool(this.prisma, input.businessId),
      createEscalateToSupportTool(escalationDeps, escalationCtx),
    ];
    const toolsByName: Record<string, StructuredToolInterface> = {};
    for (const t of tools) toolsByName[t.name] = t;

    const llmWithTools = llm.bindTools(tools);

    const systemPrompt = buildSupportSystemPrompt({
      businessName: input.businessName,
      ownerName: input.ownerName,
      faqMatches,
      docChunks,
    });

    // Stuff the last few owner/agent turns into the message history so the
    // agent has short-term memory.
    const historyMessages = input.recentTurns.slice(-10).map((t) => {
      switch (t.role) {
        case 'user':
          return new HumanMessage(wrapOwnerMessage(t.content));
        case 'assistant':
          return new AIMessage(t.content);
        default:
          return new HumanMessage(t.content);
      }
    });

    const inputMessages = [
      new SystemMessage(systemPrompt),
      ...historyMessages,
      new HumanMessage(wrapOwnerMessage(input.message)),
    ];

    let toolCallsMade = 0;
    let escalated = false;

    const agentNode = async (graphState: typeof MessagesAnnotation.State) => {
      const response = await llmWithTools.invoke(graphState.messages);
      return { messages: [response] };
    };

    const toolNode = async (graphState: typeof MessagesAnnotation.State) => {
      const lastMessage = graphState.messages[graphState.messages.length - 1] as AIMessage;
      const results: ToolMessage[] = [];
      for (const toolCall of lastMessage.tool_calls ?? []) {
        toolCallsMade += 1;
        const t = toolsByName[toolCall.name];
        if (!t) {
          results.push(
            new ToolMessage({
              tool_call_id: toolCall.id!,
              content: `Tool ${toolCall.name} not found`,
            }),
          );
          continue;
        }
        try {
          const observation = await t.invoke(toolCall.args);
          if (toolCall.name === 'escalate_to_support') {
            // Best-effort signal back to the caller; the tool result content
            // already carries the user-facing message.
            try {
              const parsed = JSON.parse(typeof observation === 'string' ? observation : JSON.stringify(observation));
              if (parsed.escalated === true) escalated = true;
            } catch {
              /* ignore */
            }
          }
          results.push(
            new ToolMessage({
              tool_call_id: toolCall.id!,
              content:
                typeof observation === 'string' ? observation : JSON.stringify(observation),
            }),
          );
        } catch (err) {
          results.push(
            new ToolMessage({
              tool_call_id: toolCall.id!,
              content: `Tool error: ${(err as Error).message}`,
            }),
          );
        }
      }
      return { messages: results };
    };

    const shouldContinue = (graphState: typeof MessagesAnnotation.State) => {
      const lastMessage = graphState.messages[graphState.messages.length - 1];
      if (
        lastMessage instanceof AIMessage &&
        lastMessage.tool_calls?.length &&
        toolCallsMade < MAX_TOOL_CALLS
      ) {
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
    const lastMsg = result.messages[result.messages.length - 1];
    let reply =
      typeof lastMsg.content === 'string'
        ? lastMsg.content
        : JSON.stringify(lastMsg.content);

    // If the LLM stopped at a tool-call (e.g. we hit MAX_TOOL_CALLS), surface
    // a graceful fallback rather than dumping a tool args object on the owner.
    if (!reply || (lastMsg instanceof AIMessage && (lastMsg.tool_calls ?? []).length > 0)) {
      reply =
        "I'm having trouble pulling the details for that right now. Reply NO to talk to a human.";
    }

    // Append the human-helpfulness offer if needed.
    if (topic === 'NEEDS_ESCALATION' && !escalated && !/talk to a human/i.test(reply)) {
      reply += '\n\nWas this helpful? Reply NO to talk to a human.';
    }

    this.logger.debug(
      `[support] business=${input.businessId} topic=${topic} toolCalls=${toolCallsMade} escalated=${escalated}`,
    );

    return { reply, topic, toolCallsMade, escalated };
  }

  /**
   * Direct escalation path (used by the followup handler when the owner
   * replies "no" / "human" — we skip the LLM and email directly).
   */
  async directEscalate(
    businessId: string,
    reason: string,
    recentTurns: readonly ConversationTurn[],
  ): Promise<{ escalated: boolean; reason?: string }> {
    return escalateToSupport(
      {
        prisma: this.prisma,
        redis: this.redis,
        email: this.email,
        notifications: this.notifications,
        frontendUrl: this.config.get('FRONTEND_URL', { infer: true }) ?? '',
      },
      { businessId, recentTurns },
      reason,
    );
  }
}
