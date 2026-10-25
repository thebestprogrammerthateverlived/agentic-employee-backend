import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';

import { EncryptionService } from '../common/services/encryption.service';
import { OnboardingStateMachineService } from '../common/services/onboarding-state-machine.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { MetaGraphService } from './meta-graph.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';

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
    private readonly credResolver: WhatsappCredentialResolver,
    private readonly stateMachine: OnboardingStateMachineService,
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
    const si = await this.credResolver.getStatusInfoForBusiness(businessId);

    if (!si.phoneNumberId || !si.tokenEnc) {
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

    const displayBiz = {
      whatsappDisplayPhone: si.displayPhone,
      whatsappDisplayName: si.displayName,
      whatsappConnectionMode: si.connectionMode,
    };

    const lastWebhookAt = await this.redis.get(this.lastWebhookKey(businessId));

    // Try cache first.
    const cacheKey = this.metaCacheKey(businessId);
    const cached = await this.redis.get(cacheKey);
    if (cached) {
      try {
        const info = JSON.parse(cached) as MetaCachedInfo;
        return this.toPayload(info, lastWebhookAt, displayBiz, true);
      } catch {
        // fall through to a live fetch
      }
    }

    // Live fetch (fail-soft: if Meta is down we still return what we have
    // from our local DB cache so the panel renders rather than 502s).
    try {
      const token = this.encryption.decrypt(si.tokenEnc);
      const info = await this.meta.getPhoneNumberInfo(si.phoneNumberId, token);
      const flat: MetaCachedInfo = {
        display_phone_number: info.display_phone_number ?? null,
        verified_name: info.verified_name ?? null,
        quality_rating: info.quality_rating ?? null,
        status: info.status ?? null,
        throughput_level: info.throughput?.level ?? null,
      };
      await this.redis.set(cacheKey, JSON.stringify(flat), 'EX', META_INFO_CACHE_TTL_S);
      return this.toPayload(flat, lastWebhookAt, displayBiz, false);
    } catch (err) {
      this.logger.warn(
        `Meta phone-number fetch failed for business=${businessId}: ${(err as Error).message}`,
      );
      return {
        connected: true,
        phoneNumber: si.displayPhone,
        displayName: si.displayName,
        verifiedName: si.displayName,
        qualityRating: null,
        status: null,
        throughput: null,
        lastWebhookAt,
        metaCached: false,
        connectionMode: mapConnectionMode(si.connectionMode),
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Disconnect: call Meta to unsubscribe + clear local credentials. Returns
  // success even if Meta call fails — local state must always end up cleared
  // so the seller can re-onboard. The unsubscribe failure is logged.
  // ---------------------------------------------------------------------------
  async disconnect(businessId: string): Promise<{ success: true }> {
    const lockKey = `whatsapp:facebook-activation:${businessId}`;
    const claim = randomUUID();
    if (!(await this.redis.set(lockKey, claim, 'EX', 300, 'NX'))) {
      throw new ConflictException('A WhatsApp connection is being changed. Please wait and retry.');
    }
    try {
      // A broken old credential must not prevent local disabling.
      const creds = await this.credResolver.getCredentialsForBusiness(businessId).catch(() => null);
      const business = await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true, whatsappPhoneNumberId: true },
      });
      if (!business) throw new NotFoundException('Business not found');

      // Determine the correct onboarding fallback state before clearing creds.
      const disconnectTarget = await this.stateMachine.transitionOnDisconnect(businessId);

      const phones = await this.prisma.phoneNumber.findMany({
        where: { whatsappAccount: { businessId } },
        select: { phoneNumberId: true },
      });
      const trustedPhoneIds = [
        ...new Set(
          [...phones.map((phone) => phone.phoneNumberId), business.whatsappPhoneNumberId].filter(
            (id): id is string => !!id,
          ),
        ),
      ];
      // Preserve proven local sender scope atomically with credential removal.
      // Ordinary disconnect must retain recipient STOP state, including after reconnect.
      await this.prisma.$transaction([
        this.prisma.whatsappPhoneAssociation.createMany({
          data: trustedPhoneIds.map((phoneNumberId) => ({ businessId, phoneNumberId })),
          skipDuplicates: true,
        }),
        this.prisma.business.update({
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
            isLive: false,
            onboardingStatus: disconnectTarget,
          },
        }),
        this.prisma.onboardingAttempt.updateMany({
          where: { businessId },
          data: {
            tokenEnc: null,
            pinHash: null,
            completedAt: new Date(),
            lastError: 'Authorization disconnected; restart signup',
          },
        }),
        this.prisma.phoneNumber.deleteMany({
          where: {
            whatsappAccount: { businessId },
          },
        }),
        this.prisma.whatsappAccount.deleteMany({
          where: { businessId },
        }),
      ]);

      await Promise.all([
        this.redis.del(this.metaCacheKey(businessId)),
        this.redis.del(this.lastWebhookKey(businessId)),
      ]);

      // Local credentials are already gone, even if the provider rejects unsubscribe.
      if (creds && creds.connectionMode !== 'COEXISTENCE') {
        try {
          await this.meta.unsubscribeApp({ wabaId: creds.wabaId, accessToken: creds.token });
        } catch {
          this.logger.warn('Meta unsubscribe failed after local disconnect');
        }
      }
      return { success: true };
    } finally {
      await this.redis
        .eval(
          "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
          1,
          lockKey,
          claim,
        )
        .catch(() => undefined);
    }
  }

  /**
   * Record disconnection metadata on the Business. Called by the coexistence
   * webhook handler when account_update fires with disconnection_info, BEFORE
   * the actual disconnect() clears credentials.
   */
  async recordDisconnection(
    businessId: string,
    reason: string,
    initiatedBy: string,
  ): Promise<void> {
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        lastDisconnectionReason: reason,
        lastDisconnectionInitiatedBy: initiatedBy,
        lastDisconnectedAt: new Date(),
      },
    });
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
