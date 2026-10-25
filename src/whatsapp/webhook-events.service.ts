import { Injectable, Logger } from '@nestjs/common';

import { RedisService } from '../common/services/redis.service';

const LAST_KEY = (businessId: string) => `whatsapp:last_webhook:${businessId}`;
const RECENT_KEY = (businessId: string) =>
  `whatsapp:recent_events:${businessId}`;
const RECENT_LIMIT = 10;
const TTL_DAYS = 14;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

// Surface used when the webhook is for a non-tenant (control / unknown) or for
// a tenant-less event type like `message_template_status_update` (which
// always goes to the app default URL, not per-WABA overrides).
export const APP_LEVEL_BUSINESS_ID = '__app__';

export interface WebhookEventRecord {
  receivedAt: string;
  eventType: string;
  signatureValid: boolean;
  summary: string;
  /** Whitelisted account-enforcement identifiers only; never raw messages or tokens. */
  details?: { wabaId?: string; event: string; violationType?: string };
}

/**
 * Lightweight Redis-backed feed of recent webhook deliveries per business.
 * Used exclusively by the webhook-health page so operators can verify that
 * Meta is reaching us and signature validation is passing.
 *
 * Storage:
 *   whatsapp:last_webhook:{businessId}    → JSON of WebhookEventRecord (TTL 14d)
 *   whatsapp:recent_events:{businessId}   → LPUSH/LTRIM list of last 10 (TTL 14d)
 *
 * Volume is tiny (≤10 entries per tenant). TTL avoids unbounded growth for
 * tenants that go cold.
 */
@Injectable()
export class WebhookEventsService {
  private readonly logger = new Logger(WebhookEventsService.name);

  constructor(private readonly redis: RedisService) {}

  async record(
    businessId: string,
    event: Omit<WebhookEventRecord, 'receivedAt'>,
  ): Promise<void> {
    const record: WebhookEventRecord = {
      receivedAt: new Date().toISOString(),
      ...event,
    };
    const serialized = JSON.stringify(record);

    try {
      // Use a pipeline so the two writes share a roundtrip.
      await this.redis
        .multi()
        .set(LAST_KEY(businessId), serialized, 'EX', TTL_SECONDS)
        .lpush(RECENT_KEY(businessId), serialized)
        .ltrim(RECENT_KEY(businessId), 0, RECENT_LIMIT - 1)
        .expire(RECENT_KEY(businessId), TTL_SECONDS)
        .exec();
    } catch (err) {
      // Health logging must never break webhook ack
      this.logger.warn(
        `Failed to record webhook event for ${businessId}: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
    }
  }

  async getLast(businessId: string): Promise<WebhookEventRecord | null> {
    const raw = await this.redis.get(LAST_KEY(businessId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as WebhookEventRecord;
    } catch {
      return null;
    }
  }

  async getRecent(businessId: string): Promise<WebhookEventRecord[]> {
    const raw = await this.redis.lrange(RECENT_KEY(businessId), 0, RECENT_LIMIT - 1);
    return raw.flatMap<WebhookEventRecord>((entry) => {
      try {
        return [JSON.parse(entry) as WebhookEventRecord];
      } catch {
        return [];
      }
    });
  }
}
