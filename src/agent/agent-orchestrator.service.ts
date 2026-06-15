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
  ) {}

  async processMessage(params: {
    businessId: string;
    customerPhone: string;
    conversationId: string;
    messageContent: string;
    messageType: string;
  }): Promise<{ responseText: string; responseType: AgentState['responseType'] }> {
    const { businessId, customerPhone, conversationId, messageContent, messageType } = params;

    const business = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        businessName: true,
        aiTone: true,
        aiGreeting: true,
        faq: true,
        customInstructions: true,
        isLive: true,
      },
    });

    if (!business.isLive) {
      return {
        responseText: "This store isn't taking orders yet. Please check back later!",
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

    // Breach escalation (improvement #4) — count detected prompt-injection /
    // secret-probe attempts per customer. After WARN → one final warning;
    // after STOP → go silent for the cooldown AND alert the owner once.
    const breach = await this.guardrails.recordBreachAttempt(
      messageContent,
      businessId,
      customerPhone,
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
          customerPhone,
          breach.count,
          this.guardrails.injectionPatterns(messageContent).join(', ') || undefined,
        );
      }
      // Empty response → worker sends nothing (same contract as the pause gate).
      return { responseText: '', responseType: 'text' };
    }

    const categories = await this.inventorySource.getCategories(businessId);

    let state = await this.loadState(businessId, customerPhone);

    if (!state) {
      state = createInitialState({
        businessId,
        customerPhone,
        conversationId,
        currentMessage: messageContent,
        messageType,
        businessName: business.businessName,
        aiTone: business.aiTone,
        aiGreeting: business.aiGreeting ?? undefined,
        faq: business.faq as Record<string, string> | undefined,
        customInstructions: business.customInstructions ?? undefined,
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
      state.productCategories = categories;
      state.businessName = business.businessName;
      state.aiTone = business.aiTone;
      state.customInstructions = business.customInstructions ?? undefined;
    }

    state.turnCount += 1;

    const result = await this.graph.run(state);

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
      await this.saveState(businessId, customerPhone, state);
      return { responseText, responseType: 'text' };
    }

    // Update state with the new exchange
    state.messages.push({ role: 'user', content: messageContent });
    state.messages.push({ role: 'assistant', content: result.responseText });
    state.responseText = result.responseText;
    state.responseType = result.responseType;

    // Trim to last 20 messages
    if (state.messages.length > 20) {
      state.messages = state.messages.slice(-20);
    }

    await this.saveState(businessId, customerPhone, state);

    return { responseText: result.responseText, responseType: result.responseType };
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

  private stateKey(businessId: string, customerPhone: string): string {
    return `agent:${businessId}:${customerPhone}`;
  }

  private async loadState(businessId: string, customerPhone: string): Promise<AgentState | null> {
    const key = this.stateKey(businessId, customerPhone);
    const raw = await this.redis.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as AgentState;
    } catch {
      this.logger.warn(`Corrupted agent state for ${key}, will reconstruct from DB`);
      return null;
    }
  }

  private async saveState(businessId: string, customerPhone: string, state: AgentState): Promise<void> {
    const key = this.stateKey(businessId, customerPhone);
    await this.redis.set(key, JSON.stringify(state), 'EX', STATE_TTL);
  }
}
