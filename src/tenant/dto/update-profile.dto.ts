import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';

import {
  NotificationChannel,
  NotificationType,
} from '../../notifications/dto/notification-type.enum';

/** Allowed AI tones — keep in sync with the frontend Select on /settings. */
const ALLOWED_TONES = [
  'friendly',
  'professional',
  'casual',
  'formal',
  'playful',
] as const;

/** Allowed default-language codes — `auto` means "match the customer's language".
 *  Kept short on purpose so the agent prompt stays simple. */
const ALLOWED_LANGUAGES = ['auto', 'en', 'yo', 'ha', 'ig', 'pidgin'] as const;

const FAQ_MAX_PAIRS = 30;
const FAQ_QUESTION_MAX_LEN = 280;
const FAQ_ANSWER_MAX_LEN = 1024;

/**
 * Validates `faq` as a Record<string,string> with bounded sizes. We don't use
 * the @ValidateNested + class-transformer approach used previously because the
 * agent reads `faq` as a flat key→value map (see agent/prompts.ts), and forcing
 * a Q/A object array creates a frontend/backend shape mismatch.
 */
@ValidatorConstraint({ name: 'FaqRecord', async: false })
class FaqRecordConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === undefined || value === null) return true;
    if (typeof value !== 'object' || Array.isArray(value)) return false;

    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > FAQ_MAX_PAIRS) return false;

    for (const [k, v] of entries) {
      if (typeof k !== 'string') return false;
      const trimmedKey = k.trim();
      if (trimmedKey.length === 0) return false;
      if (trimmedKey.length > FAQ_QUESTION_MAX_LEN) return false;
      if (typeof v !== 'string') return false;
      if (v.length > FAQ_ANSWER_MAX_LEN) return false;
    }
    return true;
  }

  defaultMessage(): string {
    return `faq must be an object of at most ${FAQ_MAX_PAIRS} {question:answer} pairs; questions must be non-empty strings ≤${FAQ_QUESTION_MAX_LEN} chars; answers must be strings ≤${FAQ_ANSWER_MAX_LEN} chars`;
  }
}

/** Strip empty/whitespace-only keys and trim every key. Called via @Transform
 *  before validation so the constraint above sees a clean record. */
function sanitizeFaq(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof k !== 'string') continue;
    const trimmed = k.trim();
    if (!trimmed) continue;
    if (typeof v !== 'string') continue;
    out[trimmed] = v;
  }
  return out;
}

const NOTIFICATION_TYPES = new Set(Object.values(NotificationType));
const NOTIFICATION_CHANNELS = new Set(Object.values(NotificationChannel));

@ValidatorConstraint({ name: 'NotificationPrefsRecord', async: false })
class NotificationPrefsConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === undefined || value === null) return true;
    if (typeof value !== 'object' || Array.isArray(value)) return false;

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!NOTIFICATION_TYPES.has(k as NotificationType)) return false;
      if (!Array.isArray(v)) return false;
      for (const ch of v) {
        if (typeof ch !== 'string' || !NOTIFICATION_CHANNELS.has(ch as NotificationChannel))
          return false;
      }
    }
    return true;
  }

  defaultMessage(): string {
    return 'notificationPrefs must be { <NotificationType>: ("EMAIL"|"WHATSAPP")[] }';
  }
}

/** Events whose customer message may fall outside the 24h window. Keep in sync
 *  with `TransactionalEvent` in outbound-notification.service.ts + the UI. */
const OUTSIDE_WINDOW_EVENTS = new Set([
  'ORDER_PAID',
  'SHIPMENT_DELIVERED',
  'REFUND_EXECUTED',
]);

@ValidatorConstraint({ name: 'EventTemplatesRecord', async: false })
class EventTemplatesConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === undefined || value === null) return true;
    if (typeof value !== 'object' || Array.isArray(value)) return false;

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!OUTSIDE_WINDOW_EVENTS.has(k)) return false;
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      const m = v as Record<string, unknown>;
      if (
        typeof m.templateName !== 'string' ||
        m.templateName.trim().length === 0 ||
        m.templateName.length > 512
      ) {
        return false;
      }
      if (
        m.language !== undefined &&
        (typeof m.language !== 'string' || m.language.length > 10)
      ) {
        return false;
      }
    }
    return true;
  }

  defaultMessage(): string {
    return 'eventTemplates must be { (ORDER_PAID|SHIPMENT_DELIVERED|REFUND_EXECUTED): { templateName: string, language?: string } }';
  }
}

export class UpdateProfileDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  businessName?: string;

  @IsOptional()
  @IsString()
  @IsIn(ALLOWED_TONES, {
    message: `aiTone must be one of: ${ALLOWED_TONES.join(', ')}`,
  })
  aiTone?: (typeof ALLOWED_TONES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(280)
  aiGreeting?: string;

  @IsOptional()
  @IsString()
  @IsIn(ALLOWED_LANGUAGES, {
    message: `defaultLanguage must be one of: ${ALLOWED_LANGUAGES.join(', ')}`,
  })
  defaultLanguage?: (typeof ALLOWED_LANGUAGES)[number];

  /**
   * FAQ stored as a `Record<string, string>` ({ question: answer }). The agent
   * prompt iterates entries directly (see agent/prompts.ts) — keep the shape
   * flat so we don't have to translate at read time.
   */
  @IsOptional()
  @IsObject()
  @Transform(({ value }) => sanitizeFaq(value))
  @Validate(FaqRecordConstraint)
  faq?: Record<string, string>;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  customInstructions?: string;

  // Re-engagement: opt-in for the AI to also nudge the customer in-window on an
  // unpaid order (default off — the primary is the owner-escalation follow-up).
  @IsOptional()
  @IsBoolean()
  aiFollowupEnabled?: boolean;

  /**
   * Per-NotificationType → enabled channels (EMAIL / WHATSAPP). Persisted to
   * `Business.notificationPrefs` (JSONB). Unknown enum values rejected; the
   * SettingsPage UI mirrors this shape one-to-one.
   */
  @IsOptional()
  @IsObject()
  @Validate(NotificationPrefsConstraint)
  notificationPrefs?: Record<string, NotificationChannel[]>;

  // ---- Receipts ----
  @IsOptional()
  @IsBoolean()
  vatRegistered?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  vatNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  businessAddress?: string;

  @IsOptional()
  @IsString()
  @MaxLength(280)
  receiptFooterNote?: string;

  // ---- Outside-24h-window template sending (owner-gated, OFF by default) ----
  @IsOptional()
  @IsBoolean()
  outsideWindowTemplatesEnabled?: boolean;

  /**
   * Maps a transactional event to one of the owner's approved templates, used
   * only when the customer-service window has closed. Shape:
   *   { ORDER_PAID: { templateName, language }, ... }
   */
  @IsOptional()
  @IsObject()
  @Validate(EventTemplatesConstraint)
  eventTemplates?: Record<string, { templateName: string; language?: string }>;
}
