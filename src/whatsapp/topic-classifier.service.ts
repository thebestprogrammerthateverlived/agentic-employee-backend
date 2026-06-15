import { Injectable, Logger } from '@nestjs/common';
import { createChatModel } from '../common/llm.factory';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';


export type ControlTopic = 'STOCK' | 'SUPPORT' | 'OTHER';

const TOPIC_CLASSIFIER_SYSTEM = `You classify a single WhatsApp message from a verified business owner on the AgentEmployee platform control number. Output ONE of these labels and nothing else:

- STOCK: the owner is changing or asking about their own inventory ("sold 3 red shoes", "received 12 packs", "set jeans stock to 20", "how many cups do I have left").
- SUPPORT: the owner is asking a question about AgentEmployee itself — billing, agent settings, WhatsApp connection, payments to their bank, how-to questions, troubleshooting, refunds, escalations to a human.
- OTHER: ambiguous, off-topic, greeting, or unrelated chitchat.

Reply with ONLY the label.`;

/**
 * Tiny router-level classifier shared between the P6 stock agent and the P7
 * support agent. Uses GEMINI_FAST_MODEL when configured so the cost is trivial.
 *
 * Returns 'OTHER' as a safe default whenever the LLM call fails or the
 * Gemini key isn't configured (e.g. local scaffold without GOOGLE_API_KEY)
 * — the control router treats OTHER as 'ask one clarifying question'.
 */
@Injectable()
export class TopicClassifierService {
  private readonly logger = new Logger(TopicClassifierService.name);

  async classify(message: string): Promise<ControlTopic> {
    if (!process.env.AWS_BEARER_TOKEN_BEDROCK) {
      this.logger.warn('No AWS_BEARER_TOKEN_BEDROCK — defaulting topic to OTHER');
      return 'OTHER';
    }

    const llm = createChatModel({ temperature: 0, maxTokens: 16 });

    try {
      const out = await llm.invoke([
        new SystemMessage(TOPIC_CLASSIFIER_SYSTEM),
        new HumanMessage(message),
      ]);
      const raw = typeof out.content === 'string' ? out.content : JSON.stringify(out.content);
      const normalized = raw.trim().toUpperCase();
      if (normalized.includes('STOCK')) return 'STOCK';
      if (normalized.includes('SUPPORT')) return 'SUPPORT';
      return 'OTHER';
    } catch (err) {
      this.logger.warn(
        `Topic classifier failed: ${(err as Error).message} — defaulting to OTHER`,
      );
      return 'OTHER';
    }
  }
}
