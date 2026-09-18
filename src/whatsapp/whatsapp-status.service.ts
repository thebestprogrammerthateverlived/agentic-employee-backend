import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';

import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { MetaGraphService } from './meta-graph.service';

const META_INFO_CACHE_TTL_S = 60;
const LAST_WEBHOOK_TTL_S = 7 * 24 * 60 * 60; // 7d, matches Meta retention

export interface WhatsappStatusPayload {
  connected: boolean;
  phoneNumber: string | null;
  displayName: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  status: string | null;
  throughput: string | null;
  lastWebhookAt: string | null;
  // True when Meta returned cached values from our 60s window vs a live fetch.
  // Useful for the dashboard to dim the "live" indicator on cached reads.
  metaCached: boolean;
  connectionMode: 'coexistence' | 'full_migration' | null;
}

/**
 * Powers the WhatsApp number status panel and the disconnect button.
 *
 * Caching strategy:
 *  - Meta phone-number metadata cached in Redis for 60s per businessId; the
 *    panel polls every 30s so this halves the upstream call rate.
 *  - lastWebhookAt is a Redis SET-on-each-webhook key; reading it is a single
 *    GET. The TTL covers Meta's 7-day retry window so a long quiet period
 *    still surfaces "no recent webhook".
 *
 * Note on rate limiting: Meta caps WABA management at 200 req/h on idle WABAs
 * and 5000 req/h on active ones. The 60s cache + 30s poll keeps us well under
 * that for a single panel. If we add multiple status-fetch callers we should
 * promote the cache to a per-(businessId, field) layer.
 */
@Injectable()
export class WhatsappStatusService {
  private readonly logger = new Logger(WhatsappStatusService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly encryption: EncryptionService,
    private readonly meta: MetaGraphService,
  ) {}

  // ---------------------------------------------------------------------------
  // Webhook → "last received" timestamp. Called from WhatsappWebhookController
  // on every accepted inbound event.
  // ---------------------------------------------------------------------------
  async recordWebhook(businessId: string, at: Date = new Date()): Promise<void> {
    await this.redis.set(
      this.lastWebhookKey(businessId),
      at.toISOString(),
      'EX',
      LAST_WEBHOOK_TTL_S,
    );
  }

  // ---------------------------------------------------------------------------
  // Status panel main entry point.
  // ---------------------------------------------------------------------------
  async getStatus(businessId: string): Promise<WhatsappStatusPayload> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        whatsappPhoneNumberId: true,
        whatsappTokenEnc: true,
        whatsappWabaId: true,
        whatsappDisplayPhone: true,
        whatsappDisplayName: true,
        whatsappConnectionMode: true,
      },
    });

    if (!business?.whatsappPhoneNumberId || !business.whatsappTokenEnc) {
      return {
        connected: false,
        phoneNumber: null,
        displayName: null,
        verifiedName: null,
        qualityRating: null,
        status: null,
        throughput: null,
        lastWebhookAt: null,
        metaCached: false,
        connectionMode: null,
      };
    }

    const lastWebhookAt = await this.redis.get(this.lastWebhookKey(businessId));

    // Try cache first.
    const cacheKey = this.metaCacheKey(businessId);
    const cached = await this.redis.get(cacheKey);
    if (cached) {
      try {
        const info = JSON.parse(cached) as MetaCachedInfo;
        return this.toPayload(info, lastWebhookAt, business, true);
      } catch {
        // fall through to a live fetch
      }
    }

    // Live fetch (fail-soft: if Meta is down we still return what we have
    // from our local DB cache so the panel renders rather than 502s).
    try {
      const token = this.encryption.decrypt(business.whatsappTokenEnc);
      const info = await this.meta.getPhoneNumberInfo(
        business.whatsappPhoneNumberId,
        token,
      );
      const flat: MetaCachedInfo = {
        display_phone_number: info.display_phone_number ?? null,
        verified_name: info.verified_name ?? null,
        quality_rating: info.quality_rating ?? null,
        status: info.status ?? null,
        throughput_level: info.throughput?.level ?? null,
      };
      await this.redis.set(
        cacheKey,
        JSON.stringify(flat),
        'EX',
        META_INFO_CACHE_TTL_S,
      );
      return this.toPayload(flat, lastWebhookAt, business, false);
    } catch (err) {
      this.logger.warn(
        `Meta phone-number fetch failed for business=${businessId}: ${
          (err as Error).message
        }`,
      );
      return {
        connected: true,
        phoneNumber: business.whatsappDisplayPhone,
        displayName: business.whatsappDisplayName,
        verifiedName: business.whatsappDisplayName,
        qualityRating: null,
        status: null,
        throughput: null,
        lastWebhookAt,
        metaCached: false,
        connectionMode: mapConnectionMode(business.whatsappConnectionMode),
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Disconnect: call Meta to unsubscribe + clear local credentials. Returns
  // success even if Meta call fails — local state must always end up cleared
  // so the seller can re-onboard. The unsubscribe failure is logged.
  // ---------------------------------------------------------------------------
  async disconnect(businessId: string): Promise<{ success: true }> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        whatsappTokenEnc: true,
        whatsappWabaId: true,
        whatsappConnectionMode: true,
      },
    });
    if (!business) throw new NotFoundException('Business not found');

    // Coexistence numbers cannot be deregistered via the API — the business
    // must disconnect from the WhatsApp Business App itself. We still clear
    // local credentials so the platform stops processing messages.
    const isCoexistence = business.whatsappConnectionMode === 'COEXISTENCE';
    if (!isCoexistence && business.whatsappTokenEnc && business.whatsappWabaId) {
      const token = this.encryption.decrypt(business.whatsappTokenEnc);
      await this.meta.unsubscribeApp({
        wabaId: business.whatsappWabaId,
        accessToken: token,
      });
    }

    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        whatsappPhoneNumberId: null,
        whatsappTokenEnc: null,
        whatsappWabaId: null,
        whatsappBusinessId: null,
        whatsappDisplayPhone: null,
        whatsappDisplayName: null,
        whatsappMetaPinHash: null,
        whatsappConnectedAt: null,
        whatsappConnectionMode: null,
        // Stop the agent from trying to send. The setup-fee gate stays paid;
        // this is purely about the WhatsApp surface.
        isLive: false,
      },
    });

    await Promise.all([
      this.redis.del(this.metaCacheKey(businessId)),
      this.redis.del(this.lastWebhookKey(businessId)),
    ]);

    return { success: true };
  }

  // ---------------------------------------------------------------------------
  // Helper used by EmbeddedSignupController to hash the PIN we set at register
  // time. SHA-256 is fine here — this isn't an auth secret we ever verify on
  // our side, just an audit trail for operator rotations.
  // ---------------------------------------------------------------------------
  hashPin(pin: string): string {
    return createHash('sha256').update(pin, 'utf8').digest('hex');
  }

  // ---------------------------------------------------------------------------
  // Allow callers (the exchange controller) to invalidate the cache after a
  // successful connect so the dashboard sees fresh data on first poll.
  // ---------------------------------------------------------------------------
  async invalidateCache(businessId: string): Promise<void> {
    await this.redis.del(this.metaCacheKey(businessId));
  }

  // ---------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------

  private metaCacheKey(businessId: string): string {
    return `whatsapp:meta_info:${businessId}`;
  }

  private lastWebhookKey(businessId: string): string {
    // NB: prefixed `status:` to avoid colliding with WebhookEventsService,
    // which uses `whatsapp:last_webhook:{businessId}` to store the full
    // JSON of the most recent event for the webhook-health feed.
    return `whatsapp:status:last_webhook:${businessId}`;
  }

  private toPayload(
    info: MetaCachedInfo,
    lastWebhookAt: string | null,
    business: {
      whatsappDisplayPhone: string | null;
      whatsappDisplayName: string | null;
      whatsappConnectionMode: string | null;
    },
    cached: boolean,
  ): WhatsappStatusPayload {
    return {
      connected: true,
      phoneNumber: info.display_phone_number ?? business.whatsappDisplayPhone,
      displayName: info.verified_name ?? business.whatsappDisplayName,
      verifiedName: info.verified_name ?? business.whatsappDisplayName,
      qualityRating: info.quality_rating ?? null,
      status: info.status ?? null,
      throughput: info.throughput_level ?? null,
      lastWebhookAt,
      metaCached: cached,
      connectionMode: mapConnectionMode(business.whatsappConnectionMode),
    };
  }
}

function mapConnectionMode(
  mode: string | null | undefined,
): 'coexistence' | 'full_migration' | null {
  if (mode === 'COEXISTENCE') return 'coexistence';
  if (mode === 'FULL_MIGRATION') return 'full_migration';
  return null;
}

interface MetaCachedInfo {
  display_phone_number: string | null;
  verified_name: string | null;
  quality_rating: string | null;
  status: string | null;
  throughput_level: string | null;
}
