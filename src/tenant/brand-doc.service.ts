import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createChatModel } from '../common/llm.factory';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';

import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { GoogleOAuthService } from '../inventory/google-oauth.service';

/**
 * Brand-doc extraction.
 *
 * Pulls plain-text from a seller-owned Google Doc (Drive `export` endpoint) and
 * asks Gemini to extract AI-personality suggestions (tone, greeting, FAQ,
 * custom instructions, default language). The owner then reviews + applies the
 * result via the existing PATCH /tenant/profile — this service NEVER writes to
 * the Business row directly.
 *
 * Why this lives in the tenant module:
 *  - It produces inputs to UpdateProfileDto, not inventory.
 *  - It reuses the same Google OAuth refresh-token already granted at Sheets
 *    connect — `drive.readonly` is already in the scope set (see
 *    inventory/google-oauth.service.ts), so the seller doesn't need a second
 *    consent screen.
 *
 * Privacy note: the doc's plain-text body is sent to Google Gemini for
 * extraction. Sellers connecting a brand doc implicitly consent to this — make
 * sure the privacy policy / DPIA covers it.
 */

const ALLOWED_TONES = [
  'friendly',
  'professional',
  'casual',
  'formal',
  'playful',
] as const;
const ALLOWED_LANGUAGES = [
  'auto',
  'en',
  'yo',
  'ha',
  'ig',
  'pidgin',
] as const;

/** Maximum number of bytes of doc text we send to Gemini. Larger than this and
 *  we truncate — keeps extraction cost bounded for the long-doc case. */
const MAX_DOC_TEXT_BYTES = 30 * 1024;
const FAQ_MAX_PAIRS = 30;
const FAQ_QUESTION_MAX_LEN = 280;
const FAQ_ANSWER_MAX_LEN = 1024;
const GREETING_MAX_LEN = 280;
const CUSTOM_INSTRUCTIONS_MAX_LEN = 4000;

export interface BrandDocExtractionResult {
  aiTone?: (typeof ALLOWED_TONES)[number];
  aiGreeting?: string;
  faq?: Record<string, string>;
  customInstructions?: string;
  defaultLanguage?: (typeof ALLOWED_LANGUAGES)[number];
}

interface DriveErrorResponse {
  error?: { message?: string; code?: number };
}

@Injectable()
export class BrandDocService {
  private readonly logger = new Logger(BrandDocService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly oauth: GoogleOAuthService,
  ) {}

  /**
   * Resolve the Doc ID from a raw ID or a full Docs URL of the shape
   * `https://docs.google.com/document/d/<ID>/edit`, fetch the doc as plain
   * text via Drive's export endpoint, then ask Gemini to extract a suggested
   * AI-personality payload. The caller is responsible for showing it to the
   * owner and calling PATCH /tenant/profile after they approve.
   */
  async extractFromDriveDoc(
    businessId: string,
    docIdOrUrl: string,
  ): Promise<BrandDocExtractionResult> {
    const docId = this.resolveDocId(docIdOrUrl);

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { googleRefreshTokenEnc: true },
    });
    if (!business) {
      throw new BadRequestException('Business not found');
    }
    if (!business.googleRefreshTokenEnc) {
      throw new BadRequestException(
        'Connect Google first (Inventory → Google Sheets).',
      );
    }

    // Decrypt + refresh — same pattern as GoogleSheetsInventorySource. We do
    // NOT cache the access token here; brand-doc imports are rare (rate-limited
    // to 10/hour at the controller) and the OAuth refresh round-trip is cheap.
    let refreshToken: string;
    try {
      refreshToken = this.encryption.decrypt(business.googleRefreshTokenEnc);
    } catch (err) {
      this.logger.error(
        `Failed to decrypt Google refresh token for business=${businessId}: ${
          (err as Error).message
        }`,
      );
      throw new ServiceUnavailableException(
        'Stored Google credentials are unreadable — please reconnect Google (Inventory → Google Sheets).',
      );
    }

    const { accessToken } = await this.oauth.refreshAccessToken(refreshToken);

    const docText = await this.fetchDocAsPlainText(docId, accessToken);
    if (!docText.trim()) {
      throw new BadRequestException(
        'The selected Google Doc is empty — add some content (brand voice, FAQs, policies) and try again.',
      );
    }

    return this.extractWithGemini(docText);
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  private resolveDocId(input: string): string {
    const trimmed = (input ?? '').trim();
    if (!trimmed) {
      throw new BadRequestException('docIdOrUrl is required.');
    }
    // Accept https://docs.google.com/document/d/<ID>/edit?...  or just the ID.
    const m = trimmed.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
    const id = m && m[1] ? m[1] : trimmed.split('/')[0].split('?')[0].split('#')[0];
    if (!/^[a-zA-Z0-9_-]{10,}$/.test(id)) {
      throw new BadRequestException(
        'Could not parse a Google Doc ID from that input.',
      );
    }
    return id;
  }

  /**
   * Fetch the doc as plain text via Drive `files.export`. Caps the body at
   * MAX_DOC_TEXT_BYTES to keep Gemini cost bounded; truncation is logged.
   */
  private async fetchDocAsPlainText(
    docId: string,
    accessToken: string,
  ): Promise<string> {
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      docId,
    )}/export?mimeType=text/plain`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      let message = `Drive export failed (${res.status})`;
      try {
        const data = (await res.json()) as DriveErrorResponse;
        if (data.error?.message) message = data.error.message;
      } catch {
        // non-JSON error body — keep status-based message
      }
      if (res.status === 404) {
        throw new BadRequestException(
          'Google Doc not found, or this Google account does not have access to it.',
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new BadRequestException(
          `Google denied access to that doc: ${message}`,
        );
      }
      throw new ServiceUnavailableException(message);
    }

    const text = await res.text();
    if (text.length > MAX_DOC_TEXT_BYTES) {
      this.logger.warn(
        `Brand doc ${docId} truncated from ${text.length} to ${MAX_DOC_TEXT_BYTES} bytes before Gemini extraction.`,
      );
      return text.slice(0, MAX_DOC_TEXT_BYTES);
    }
    return text;
  }

  // --------------------------------------------------------------------------
  // Gemini extraction
  // --------------------------------------------------------------------------

  private buildExtractionPrompt(): string {
    return [
      'You extract AI-assistant personality settings from a business brand/voice document.',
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
      "- Omit any key you can't confidently infer. Don't invent FAQs that aren't in the doc.",
      '- aiTone: pick the single closest match from the enum to the document\'s voice.',
      '- aiGreeting: a single short opening line the agent could use with new customers, in the document\'s voice. Skip if none implied.',
      '- faq: only entries that look like Q&A pairs in the doc (return/refund/shipping/hours/etc.).',
      '- customInstructions: business rules, policies, restrictions, things the agent must always or never do. Summarise; do not copy the entire doc.',
      '- defaultLanguage: use "auto" unless the doc explicitly mandates a single language.',
      '- Never include any other top-level keys.',
    ].join('\n');
  }

  private async extractWithGemini(
    docText: string,
  ): Promise<BrandDocExtractionResult> {
    if (!process.env.AWS_BEARER_TOKEN_BEDROCK) {
      throw new ServiceUnavailableException(
        'LLM is not configured (AWS_BEARER_TOKEN_BEDROCK missing).',
      );
    }

    const llm = createChatModel({ temperature: 0.2, maxTokens: 2048 });

    const systemPrompt = this.buildExtractionPrompt();
    const userMessage = new HumanMessage(
      [
        'Extract personality settings from the document below. Reply with JSON only.',
        '',
        '--- BEGIN DOCUMENT ---',
        docText,
        '--- END DOCUMENT ---',
      ].join('\n'),
    );

    let raw = await this.invokeGemini(llm, [
      new SystemMessage(systemPrompt),
      userMessage,
    ]);

    let parsed = this.tryParseJson(raw);
    if (!parsed) {
      // One repair retry — explicitly ask Gemini to fix its output. This is the
      // standard "model produced something close to JSON" recovery path.
      this.logger.warn(
        'Brand-doc Gemini extraction returned non-JSON; retrying with repair prompt.',
      );
      raw = await this.invokeGemini(llm, [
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
        `Brand-doc Gemini extraction failed JSON parse twice. Last response (first 200 chars): ${raw.slice(0, 200)}`,
      );
      throw new ServiceUnavailableException(
        'Brand-doc extraction failed to produce a structured response. Please try again, or edit settings manually.',
      );
    }

    return this.sanitizeExtraction(parsed);
  }

  private async invokeGemini(
    llm: ReturnType<typeof createChatModel>,
    messages: (SystemMessage | HumanMessage)[],
  ): Promise<string> {
    try {
      const response = await llm.invoke(messages);
      const content = response.content;
      if (typeof content === 'string') return content;
      // Some models return content as an array of blocks; flatten to plain text.
      if (Array.isArray(content)) {
        return content
          .map((block) => {
            if (typeof block === 'string') return block;
            if (block && typeof block === 'object' && 'text' in block) {
              const text = (block as { text?: unknown }).text;
              return typeof text === 'string' ? text : '';
            }
            return '';
          })
          .join('');
      }
      return '';
    } catch (err) {
      this.logger.error(
        `Gemini invocation failed: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        'Brand-doc extraction failed — Gemini is unavailable. Please try again later.',
      );
    }
  }

  private tryParseJson(raw: string): Record<string, unknown> | null {
    if (!raw) return null;
    // Strip common code-fence wrappers Gemini sometimes adds despite instructions.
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
      // Last-ditch: try to grab the first {...} block in the response.
      const start = stripped.indexOf('{');
      const end = stripped.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          const parsed = JSON.parse(stripped.slice(start, end + 1));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // fall through
        }
      }
      return null;
    }
  }

  /**
   * Coerce the (untrusted) Gemini output into our return shape, dropping any
   * keys we don't expect and clamping field lengths. This is a belt-and-braces
   * pass; the eventual PATCH /tenant/profile also runs class-validator on it.
   */
  private sanitizeExtraction(
    raw: Record<string, unknown>,
  ): BrandDocExtractionResult {
    const out: BrandDocExtractionResult = {};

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
