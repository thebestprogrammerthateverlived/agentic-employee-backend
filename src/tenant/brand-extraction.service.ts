import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';

import { createChatModel } from '../common/llm.factory';

/**
 * Brand / business-info extraction core. Turns a blob of plain text (pasted by
 * the seller, or parsed from an uploaded document, or fetched from a Drive doc)
 * into suggested AI-personality settings — tone, greeting, FAQ pairs, custom
 * instructions, default language — for the owner to review and apply via
 * PATCH /tenant/profile. It NEVER writes to the Business row.
 *
 * Dependency-light by design: it only needs the LLM factory, so the
 * paste/upload paths don't drag in Prisma / Google OAuth. (The future Drive
 * "pick a doc" path will fetch the text elsewhere and call extractFromText.)
 */

const ALLOWED_TONES = [
  'friendly',
  'professional',
  'casual',
  'formal',
  'playful',
] as const;
const ALLOWED_LANGUAGES = ['auto', 'en', 'yo', 'ha', 'ig', 'pidgin'] as const;

/** Cap on text sent to the LLM — bounds cost for the long-document case. */
const MAX_TEXT_BYTES = 30 * 1024;
const FAQ_MAX_PAIRS = 30;
const FAQ_QUESTION_MAX_LEN = 280;
const FAQ_ANSWER_MAX_LEN = 1024;
const GREETING_MAX_LEN = 280;
const CUSTOM_INSTRUCTIONS_MAX_LEN = 4000;

export interface BrandExtractionResult {
  aiTone?: (typeof ALLOWED_TONES)[number];
  aiGreeting?: string;
  faq?: Record<string, string>;
  customInstructions?: string;
  defaultLanguage?: (typeof ALLOWED_LANGUAGES)[number];
}

@Injectable()
export class BrandExtractionService {
  private readonly logger = new Logger(BrandExtractionService.name);

  /**
   * Extract suggested personality settings from a blob of text. Truncates
   * oversized input, runs the LLM with one JSON-repair retry, and sanitizes the
   * (untrusted) model output into our shape. Throws BadRequest on empty text.
   */
  async extractFromText(text: string): Promise<BrandExtractionResult> {
    const trimmed = (text ?? '').trim();
    if (!trimmed) {
      throw new BadRequestException(
        'No text to read. Paste your business info or upload a document with content.',
      );
    }
    const bounded =
      trimmed.length > MAX_TEXT_BYTES ? trimmed.slice(0, MAX_TEXT_BYTES) : trimmed;
    if (bounded.length < trimmed.length) {
      this.logger.warn(
        `Brand extraction input truncated from ${trimmed.length} to ${MAX_TEXT_BYTES} chars.`,
      );
    }
    return this.runLlm(bounded);
  }

  private async runLlm(docText: string): Promise<BrandExtractionResult> {
    if (!process.env.AWS_BEARER_TOKEN_BEDROCK) {
      throw new ServiceUnavailableException(
        'AI is not configured (AWS_BEARER_TOKEN_BEDROCK missing).',
      );
    }

    const llm = createChatModel({ temperature: 0.2, maxTokens: 2048 });
    const systemPrompt = this.buildExtractionPrompt();
    const userMessage = new HumanMessage(
      [
        'Extract personality settings from the text below. Reply with JSON only.',
        '',
        '--- BEGIN TEXT ---',
        docText,
        '--- END TEXT ---',
      ].join('\n'),
    );

    let raw = await this.invoke(llm, [
      new SystemMessage(systemPrompt),
      userMessage,
    ]);
    let parsed = this.tryParseJson(raw);

    if (!parsed) {
      this.logger.warn('Brand extraction returned non-JSON; retrying with repair prompt.');
      raw = await this.invoke(llm, [
        new SystemMessage(systemPrompt),
        userMessage,
        new HumanMessage(
          'Your previous reply was not valid JSON. Reply with ONLY valid JSON matching the schema above. No markdown fences, no commentary.',
        ),
      ]);
      parsed = this.tryParseJson(raw);
    }

    if (!parsed) {
      this.logger.error(
        `Brand extraction failed JSON parse twice. Last response (first 200 chars): ${raw.slice(0, 200)}`,
      );
      throw new ServiceUnavailableException(
        'The AI could not structure that text. Please try again, or edit settings manually.',
      );
    }

    return this.sanitize(parsed);
  }

  private buildExtractionPrompt(): string {
    return [
      'You extract AI-assistant personality settings from a business brand/voice/info document.',
      '',
      'Return ONLY valid JSON, no markdown fences, no commentary. Schema:',
      '{',
      '  "aiTone"?: "friendly" | "professional" | "casual" | "formal" | "playful",',
      '  "aiGreeting"?: string (max 280 chars),',
      '  "faq"?: { [question: string]: string } (max 30 pairs; questions max 280 chars; answers max 1024 chars),',
      '  "customInstructions"?: string (max 4000 chars; rules, policies, do/don\'t),',
      '  "defaultLanguage"?: "auto" | "en" | "yo" | "ha" | "ig" | "pidgin"',
      '}',
      '',
      'Rules:',
      "- Omit any key you can't confidently infer. Don't invent FAQs that aren't supported by the text.",
      "- aiTone: pick the single closest match from the enum to the text's voice.",
      '- aiGreeting: a single short opening line the agent could use with new customers. Skip if none implied.',
      '- faq: turn anything that reads like a customer question + answer (returns/refunds/shipping/hours/sizing/payment/etc.) into a Q&A pair. Phrase the key as a natural customer question.',
      '- customInstructions: business rules, policies, restrictions, things the agent must always or never do. Summarise; do not copy the entire text.',
      '- defaultLanguage: use "auto" unless the text explicitly mandates a single language.',
      '- Never include any other top-level keys.',
    ].join('\n');
  }

  private async invoke(
    llm: ReturnType<typeof createChatModel>,
    messages: (SystemMessage | HumanMessage)[],
  ): Promise<string> {
    try {
      const response = await llm.invoke(messages);
      const content = response.content;
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        return content
          .map((block) => {
            if (typeof block === 'string') return block;
            if (block && typeof block === 'object' && 'text' in block) {
              const t = (block as { text?: unknown }).text;
              return typeof t === 'string' ? t : '';
            }
            return '';
          })
          .join('');
      }
      return '';
    } catch (err) {
      this.logger.error(`LLM invocation failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException(
        'AI extraction is unavailable right now. Please try again later.',
      );
    }
  }

  private tryParseJson(raw: string): Record<string, unknown> | null {
    if (!raw) return null;
    const stripped = raw
      .replace(/^\s*```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/i, '')
      .trim();
    try {
      const parsed = JSON.parse(stripped);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      const start = stripped.indexOf('{');
      const end = stripped.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          const parsed = JSON.parse(stripped.slice(start, end + 1));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          /* fall through */
        }
      }
      return null;
    }
  }

  /** Coerce the untrusted LLM output into our shape, clamping lengths + enums.
   *  PATCH /tenant/profile re-validates with class-validator as a second pass. */
  private sanitize(raw: Record<string, unknown>): BrandExtractionResult {
    const out: BrandExtractionResult = {};

    if (typeof raw.aiTone === 'string') {
      const t = raw.aiTone.toLowerCase().trim();
      if ((ALLOWED_TONES as readonly string[]).includes(t)) {
        out.aiTone = t as (typeof ALLOWED_TONES)[number];
      }
    }
    if (typeof raw.aiGreeting === 'string') {
      const g = raw.aiGreeting.trim();
      if (g) out.aiGreeting = g.slice(0, GREETING_MAX_LEN);
    }
    if (typeof raw.defaultLanguage === 'string') {
      const l = raw.defaultLanguage.toLowerCase().trim();
      if ((ALLOWED_LANGUAGES as readonly string[]).includes(l)) {
        out.defaultLanguage = l as (typeof ALLOWED_LANGUAGES)[number];
      }
    }
    if (typeof raw.customInstructions === 'string') {
      const c = raw.customInstructions.trim();
      if (c) out.customInstructions = c.slice(0, CUSTOM_INSTRUCTIONS_MAX_LEN);
    }
    if (raw.faq && typeof raw.faq === 'object' && !Array.isArray(raw.faq)) {
      const faq: Record<string, string> = {};
      let count = 0;
      for (const [k, v] of Object.entries(raw.faq as Record<string, unknown>)) {
        if (count >= FAQ_MAX_PAIRS) break;
        if (typeof k !== 'string' || typeof v !== 'string') continue;
        const key = k.trim().slice(0, FAQ_QUESTION_MAX_LEN);
        if (!key) continue;
        faq[key] = v.slice(0, FAQ_ANSWER_MAX_LEN);
        count += 1;
      }
      if (Object.keys(faq).length > 0) out.faq = faq;
    }

    return out;
  }
}
