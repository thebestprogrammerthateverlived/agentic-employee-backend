import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { SupportAgentGraphService } from './support-agent-graph.service';
import { isExplicitHumanRequest, isHumanRequestReply } from './tools/escalation.tool';

export interface ConversationTurn {
  role: 'user' | 'assistant' | 'system';
  content: string;
  at: string;
}

interface SupportSessionState {
  recentTurns: ConversationTurn[];
  // True after the agent's previous reply ended with "Reply NO to talk to a
  // human" — used by the followup handler to escalate a "no" without an LLM
  // round-trip.
  awaitingHumanConfirm: boolean;
}

const STATE_TTL_S = 60 * 60 * 24; // 24h
const MAX_HISTORY_TURNS = 20;

/**
 * Entry point for the platform-support agent (P7).
 *
 * The control-router calls handleControlMessage(businessId, message). We:
 *   1. Load this owner's prior turns from Redis.
 *   2. If the previous reply offered escalation and the current message looks
 *      like "yes/no/human", escalate directly without re-running the LLM.
 *   3. Otherwise run the LangGraph ReAct agent.
 *   4. Persist the new turn pair back to Redis.
 *
 * State is per-(businessId), not per-(businessId, customerPhone) — there's
 * only one owner per business and the control number is shared, so the
 * conversation is 1:1.
 */
@Injectable()
export class SupportAgentService {
  private readonly logger = new Logger(SupportAgentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly graph: SupportAgentGraphService,
  ) { }

  /** Lets the control router handle human requests before stock/topic routing. */
  async tryHandleHumanEscalation(
    businessId: string,
    message: string,
    opts: { allowNegativeReply?: boolean } = {},
  ): Promise<string | null> {
    const state = (await this.loadState(businessId)) ?? {
      recentTurns: [],
      awaitingHumanConfirm: false,
    };
    return this.humanEscalationReply(
      businessId,
      message,
      state,
      opts.allowNegativeReply ?? true,
    );
  }

  async handleControlMessage(
    businessId: string,
    message: string,
  ): Promise<string> {
    this.logger.debug(
      `Support message from business ${businessId} (${message.length} chars)`,
    );

    const state = (await this.loadState(businessId)) ?? {
      recentTurns: [],
      awaitingHumanConfirm: false,
    };

    const escalationReply = await this.humanEscalationReply(businessId, message, state, true);
    if (escalationReply !== null) return escalationReply;

    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: { businessName: true, ownerName: true },
    });

    const result = await this.graph.run({
      businessId,
      businessName: biz.businessName,
      ownerName: biz.ownerName,
      message,
      recentTurns: state.recentTurns,
    });

    const offersEscalation =
      /reply no to talk to a human/i.test(result.reply) || result.topic === 'NEEDS_ESCALATION';

    await this.recordTurns(
      businessId,
      state,
      message,
      result.reply,
      offersEscalation && !result.escalated,
    );

    return result.reply;
  }

  private async humanEscalationReply(
    businessId: string,
    message: string,
    state: SupportSessionState,
    allowNegativeReply: boolean,
  ): Promise<string | null> {
    const explicit = isExplicitHumanRequest(message);
    if (!explicit && !(allowNegativeReply && state.awaitingHumanConfirm && isHumanRequestReply(message))) {
      return null;
    }

    const result = await this.graph.directEscalate(
      businessId,
      explicit ? 'owner explicitly asked for human support' : 'owner asked for human after agent response',
      state.recentTurns,
    );
    let reply: string;
    if (result.escalated) {
      reply = "Done — our support team will reach out within 24 hours. You can also email customercare@agentic-employee.org directly.";
    } else if (result.reason === 'cap-exceeded') {
      reply =
        "You've already opened the daily limit of support escalations (3). Our team is on the previous ones — please email customercare@agentic-employee.org if it's urgent.";
    } else {
      reply =
        "I couldn't reach our support team automatically. Please email customercare@agentic-employee.org directly.";
    }
    await this.recordTurns(businessId, state, message, reply, false);
    return reply;
  }

  // ---------------------------------------------------------------------------
  // state helpers
  // ---------------------------------------------------------------------------

  private stateKey(businessId: string): string {
    return `support:state:${businessId}`;
  }

  private async loadState(businessId: string): Promise<SupportSessionState | null> {
    const raw = await this.redis.get(this.stateKey(businessId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as SupportSessionState;
      // Defensive: drop unexpected shapes rather than crash the worker.
      if (!Array.isArray(parsed.recentTurns)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private async recordTurns(
    businessId: string,
    state: SupportSessionState,
    userMessage: string,
    assistantReply: string,
    awaitingHumanConfirm: boolean,
  ): Promise<void> {
    const now = new Date().toISOString();
    const appended: ConversationTurn[] = [
      ...state.recentTurns,
      { role: 'user', content: userMessage, at: now },
      { role: 'assistant', content: assistantReply, at: now },
    ];
    const next: SupportSessionState = {
      recentTurns: appended.slice(-MAX_HISTORY_TURNS),
      awaitingHumanConfirm,
    };
    await this.redis.set(
      this.stateKey(businessId),
      JSON.stringify(next),
      'EX',
      STATE_TTL_S,
    );
  }
}
