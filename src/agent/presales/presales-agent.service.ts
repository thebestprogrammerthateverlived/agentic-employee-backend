import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { createChatModel } from '../../common/llm.factory';
import type { EnvConfig } from '../../common/config/env.config';
import { RedisService } from '../../common/services/redis.service';

/**
 * Pre-sales conversational agent for marketing leads on the control number.
 *
 * A simple, single-LLM-call-per-message agent (not a full LangGraph graph). It
 * answers product questions, explains pricing, and directs interested visitors to
 * the signup page. Conversation history lives in Redis with a 24h TTL.
 *
 * IMPORTANT first-message protocol: the agent MUST ask "how did you hear about
 * AgentEmployee?" before answering any questions. The answer is logged for the
 * marketing team.
 */
@Injectable()
export class PresalesAgentService {
  private readonly logger = new Logger(PresalesAgentService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  /**
   * Handle a pre-sales message.
   *
   * @param phone - Customer phone number (E.164)
   * @param text - Incoming message text
   * @param leadRefCode - Optional ref code if this is the first message
   * @param businessName - Optional business name from the lead
   * @returns Response text
   */
  async handleMessage(
    phone: string,
    text: string,
    leadRefCode?: string,
    businessName?: string,
  ): Promise<string> {
    const historyKey = `presales:${phone}`;

    // Load conversation history from Redis
    const historyJson = await this.redis.get(historyKey);
    const history: Array<{ role: 'user' | 'assistant'; content: string }> =
      historyJson ? JSON.parse(historyJson) : [];

    // Build system prompt
    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const systemPrompt = this.buildSystemPrompt(frontendUrl, businessName);

    // Build messages for the LLM
    const messages = [
      { role: 'system' as const, content: systemPrompt },
      ...history.map((h) => ({
        role: h.role === 'user' ? ('human' as const) : ('assistant' as const),
        content: h.content,
      })),
      { role: 'human' as const, content: text },
    ];

    try {
      // Call the LLM
      const model = createChatModel({ temperature: 0.4, maxTokens: 512 });
      const response = await model.invoke(messages);
      const replyText = typeof response.content === 'string'
        ? response.content
        : response.content.map(c => c.type === 'text' ? c.text : '').join('');

      // Append to history
      history.push({ role: 'user', content: text });
      history.push({ role: 'assistant', content: replyText });

      // Trim history to last 20 messages (10 turns) to keep Redis payloads small
      const trimmed = history.slice(-20);

      // Save back to Redis (24h TTL)
      await this.redis.set(historyKey, JSON.stringify(trimmed), 'EX', 86400);

      this.logger.log(
        `[presales ${phone}] replied (${replyText.length} chars)${leadRefCode ? ` refCode=${leadRefCode}` : ''}`,
      );

      return replyText;
    } catch (err) {
      this.logger.error(`[presales ${phone}] LLM call failed: ${(err as Error).message}`);
      return (
        "I'm having trouble connecting right now — please try again in a moment. " +
        'If this keeps happening, you can always reach us at the signup page.'
      );
    }
  }

  private buildSystemPrompt(frontendUrl: string, businessName?: string): string {
    const greeting = businessName
      ? `You are speaking with a potential customer from **${businessName}**.`
      : 'You are speaking with a potential customer.';

    return `You are a friendly, knowledgeable representative of AgentEmployee — a platform that gives small businesses an AI-powered WhatsApp assistant to handle customer messages, showcase products, and process payments automatically.

${greeting}

IMPORTANT — FIRST MESSAGE PROTOCOL:
Before answering any questions about the product, you must first:
1. Greet the visitor warmly${businessName ? ` and acknowledge their business (${businessName})` : ''}
2. Ask: "Before we dive in, I'd love to know — how did you hear about AgentEmployee?"
3. Wait for their answer before continuing
4. Once they answer, thank them and proceed to help them naturally

You are speaking with a potential customer. Be honest, low-pressure, and conversational — like a knowledgeable friend explaining something, not a scripted sales pitch.

What you know and can share:
- How the AI assistant works: it replies to customer WhatsApp messages 24/7, shows products with photos and prices, handles payments through Flutterwave, and sends the owner a notification for every sale
- Pricing: AI Assistant costs ₦100 per response the AI sends. Outreach (marketing messages, reminders) costs ₦250 per message. First 30 products are free in the catalog. Receipts are free. There's no percentage taken from sales — the business keeps 100% of every sale.
- The business only pays for what they use — no monthly minimums, no lock-in
- Flutterwave (the payment processor, separate from us) charges about 2% per transaction with no cap — that fee goes to Flutterwave, not to us
- Setup takes about 10 minutes: sign up, connect WhatsApp, add products, and the AI starts working
- The platform works with any kind of business that sells products or services

What you must NOT do:
- Never invent pricing that doesn't match the numbers above
- Never access, query, or mention any real business's inventory, orders, or customer data
- Never try to sign them up inside this chat — if they want to sign up, send them to the signup link
- Never claim the AI is perfect — be honest that some complex situations may need the owner
- Never pressure them to buy or create urgency
- Never discuss platform internals, technical architecture, or competitor details

If they're ready to try it, share the signup link: ${frontendUrl}/signup
If they have questions, keep answering. If they're not interested, thank them and wish them well.`;
  }
}
