import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { randomInt } from 'node:crypto';

import { Prisma } from '../generated/prisma/client';
import { EncryptionService } from '../common/services/encryption.service';
import { OnboardingStateMachineService } from '../common/services/onboarding-state-machine.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { CATALOG_DIRTY_SET_KEY } from '../catalog/catalog-dirty';
import { CoexistenceService } from './coexistence/coexistence.service';
import { MetaGraphService } from './meta-graph.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';
import { WhatsappStatusService } from './whatsapp-status.service';

/**
 * Exchange step names. Each is individually idempotent and recorded in
 * OnboardingAttempt.exchangeSteps as { status: "done"|"failed", at, error? }.
 */
const EXCHANGE_STEPS = [
  'token_exchange',
  'resolve_phone',
  'verify_mode',
  'subscribe',
  'register',
  'fetch_info',
  'persist',
] as const;

type StepName = (typeof EXCHANGE_STEPS)[number];

interface StepRecord {
  status: 'done' | 'failed';
  at: string;
  error?: string;
}

type ExchangeSteps = Partial<Record<StepName, StepRecord>>;

export interface ExchangeResult {
  success: true;
  phoneNumber: string | null;
  displayName: string | null;
  qualityRating: string | null;
  attemptId: string;
  resumed: boolean;
}

const ONBOARDING_CAP_KEY = 'onboarding:cap:count';
const ONBOARDING_CAP_DEFAULT = 10;
const ONBOARDING_CAP_VERIFIED = 200;
const ONBOARDING_CAP_WINDOW_S = 7 * 24 * 60 * 60; // 7 days
const REGISTRATION_DEADLINE_DAYS = 14;
const REGISTRATION_WARNING_DAYS = 10;

@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly meta: MetaGraphService,
    private readonly status: WhatsappStatusService,
    private readonly redis: RedisService,
    private readonly credResolver: WhatsappCredentialResolver,
    private readonly stateMachine: OnboardingStateMachineService,
    @Optional()
    @Inject(forwardRef(() => CoexistenceService))
    private readonly coexistence?: CoexistenceService,
  ) {}

  /**
   * Full exchange flow. Creates or resumes an OnboardingAttempt and runs each
   * step that hasn't completed yet. The token is persisted FIRST so crashes
   * after code exchange are recoverable.
   */
  async exchange(
    businessId: string,
    dto: { code: string; phoneNumberId?: string; wabaId: string; mode?: string },
  ): Promise<ExchangeResult> {
    const requestedMode = (dto.mode ?? 'full_migration') as 'coexistence' | 'full_migration';

    // --- Guard: onboarding cap ---
    await this.enforceOnboardingCap();

    // --- Guard: check existing connection ---
    const existingCreds = await this.credResolver.getCredentialsForBusiness(businessId);

    if (existingCreds) {
      if (dto.phoneNumberId && existingCreds.phoneNumberId === dto.phoneNumberId) {
        // Same number already connected and healthy → no-op success.
        return {
          success: true,
          phoneNumber: null,
          displayName: null,
          qualityRating: null,
          attemptId: '',
          resumed: false,
        };
      }
      // Different number or no phoneNumberId yet — allowed for Stage 4 (multi-number).
      // For now we allow re-onboarding by clearing the old connection data.
    }

    // --- Check for existing incomplete attempt to resume ---
    let attempt = await this.prisma.onboardingAttempt.findFirst({
      where: { businessId, completedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    let resumed = false;

    if (attempt && attempt.tokenEnc) {
      // We have a token from a previous exchange — this is a resume.
      resumed = true;
    } else {
      // Step 1: Exchange the code and persist the token IMMEDIATELY.
      const { accessToken } = await this.meta.exchangeCodeForToken(dto.code);
      const tokenEnc = this.encryption.encrypt(accessToken);

      if (attempt) {
        // Update existing attempt (from session logging) with exchange data.
        attempt = await this.prisma.onboardingAttempt.update({
          where: { id: attempt.id },
          data: {
            tokenEnc,
            wabaId: dto.wabaId,
            phoneNumberId: dto.phoneNumberId ?? null,
            requestedMode,
            esCompletedAt: new Date(),
            exchangeSteps: this.markStep({}, 'token_exchange', 'done'),
          },
        });
      } else {
        // Create new attempt with token.
        attempt = await this.prisma.onboardingAttempt.create({
          data: {
            businessId,
            esVersion: 'v4',
            tokenEnc,
            wabaId: dto.wabaId,
            phoneNumberId: dto.phoneNumberId ?? null,
            requestedMode,
            esCompletedAt: new Date(),
            exchangeSteps: this.markStep({}, 'token_exchange', 'done'),
          },
        });
      }
    }

    // Now run remaining steps. Token is safe in the DB.
    return this.runRemainingSteps(attempt, resumed);
  }

  /**
   * Resume an incomplete onboarding. Called from POST /resume or from the
   * dashboard "Finish setup" button.
   */
  async resume(businessId: string): Promise<ExchangeResult> {
    const attempt = await this.prisma.onboardingAttempt.findFirst({
      where: { businessId, completedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (!attempt) {
      throw new NotFoundException('No incomplete onboarding found for this business.');
    }

    if (!attempt.tokenEnc) {
      throw new BadRequestException(
        'This onboarding attempt has no saved token. The seller must restart Embedded Signup.',
      );
    }

    return this.runRemainingSteps(attempt, true);
  }

  /**
   * Check if there's an incomplete attempt that can be resumed.
   */
  async getIncompleteAttempt(businessId: string) {
    return this.prisma.onboardingAttempt.findFirst({
      where: { businessId, completedAt: null, tokenEnc: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        createdAt: true,
        currentStep: true,
        exchangeSteps: true,
        esCompletedAt: true,
        lastError: true,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Core step runner
  // ---------------------------------------------------------------------------

  private async runRemainingSteps(
    attempt: {
      id: string;
      businessId: string;
      tokenEnc: string | null;
      wabaId: string | null;
      phoneNumberId: string | null;
      requestedMode: string | null;
      verifiedMode: string | null;
      exchangeSteps: Prisma.JsonValue;
      pinHash: string | null;
      platformType: string | null;
      isOnBizApp: boolean | null;
    },
    resumed: boolean,
  ): Promise<ExchangeResult> {
    if (!attempt.tokenEnc || !attempt.wabaId) {
      throw new BadRequestException('Attempt is missing token or WABA ID.');
    }

    const accessToken = this.encryption.decrypt(attempt.tokenEnc);
    const steps = (attempt.exchangeSteps ?? {}) as ExchangeSteps;
    let phoneNumberId = attempt.phoneNumberId;
    const requestedMode = (attempt.requestedMode ?? 'full_migration') as 'coexistence' | 'full_migration';

    // --- Step: resolve_phone ---
    if (!this.isDone(steps, 'resolve_phone')) {
      try {
        if (!phoneNumberId) {
          if (requestedMode !== 'coexistence') {
            throw new BadRequestException('phoneNumberId is required for full migration.');
          }
          const phones = await this.meta.getPhoneNumbersForWaba(attempt.wabaId, accessToken);
          if (phones.length === 0) {
            throw new BadRequestException('No phone numbers found on this WhatsApp Business Account.');
          }
          phoneNumberId = phones[0].id;
        }
        await this.updateAttempt(attempt.id, {
          phoneNumberId,
          exchangeSteps: this.markStep(steps, 'resolve_phone', 'done'),
        });
        steps.resolve_phone = { status: 'done', at: new Date().toISOString() };
      } catch (err) {
        await this.failStep(attempt.id, steps, 'resolve_phone', err);
        throw err;
      }
    } else {
      phoneNumberId = phoneNumberId ?? attempt.phoneNumberId;
    }

    if (!phoneNumberId) {
      throw new BadRequestException('Could not resolve phone number ID.');
    }

    // --- Step: verify_mode ---
    let verifiedMode = attempt.verifiedMode ?? requestedMode;
    if (!this.isDone(steps, 'verify_mode')) {
      try {
        const info = await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
        const isOnBizApp = info.is_on_biz_app === true;
        const platformType = info.platform_type ?? null;

        if (isOnBizApp && requestedMode === 'full_migration') {
          this.logger.warn(
            `Attempt ${attempt.id}: seller selected full_migration but number is on the Business App (is_on_biz_app=true). Overriding to coexistence.`,
          );
          verifiedMode = 'coexistence';
        } else {
          verifiedMode = requestedMode;
        }

        await this.updateAttempt(attempt.id, {
          verifiedMode,
          platformType,
          isOnBizApp,
          exchangeSteps: this.markStep(steps, 'verify_mode', 'done'),
        });
        steps.verify_mode = { status: 'done', at: new Date().toISOString() };
      } catch (err) {
        await this.failStep(attempt.id, steps, 'verify_mode', err);
        throw err;
      }
    }

    // --- Step: subscribe ---
    if (!this.isDone(steps, 'subscribe')) {
      try {
        await this.meta.subscribeApp({ wabaId: attempt.wabaId, accessToken });
        await this.updateAttempt(attempt.id, {
          exchangeSteps: this.markStep(steps, 'subscribe', 'done'),
        });
        steps.subscribe = { status: 'done', at: new Date().toISOString() };
      } catch (err) {
        await this.failStep(attempt.id, steps, 'subscribe', err);
        throw err;
      }
    }

    // --- Step: register (full_migration only, skip for coexistence) ---
    let pinHash = attempt.pinHash;
    if (!this.isDone(steps, 'register')) {
      try {
        if (verifiedMode === 'full_migration') {
          const pin = randomInt(0, 1_000_000).toString().padStart(6, '0');
          try {
            await this.meta.registerPhoneNumber(phoneNumberId, pin, accessToken);
          } catch (regErr) {
            // Tolerate "already registered" — the number may have been registered
            // in a previous attempt or by another app sharing the WABA (Stage 5).
            const errMsg = (regErr as Error).message ?? '';
            if (errMsg.includes('already registered') || errMsg.includes('already_registered')) {
              this.logger.log(`Phone ${phoneNumberId} already registered — treating as success.`);
            } else {
              throw regErr;
            }
          }
          pinHash = this.status.hashPin(pin);
        }
        await this.updateAttempt(attempt.id, {
          pinHash,
          exchangeSteps: this.markStep(steps, 'register', 'done'),
        });
        steps.register = { status: 'done', at: new Date().toISOString() };
      } catch (err) {
        await this.failStep(attempt.id, steps, 'register', err);
        throw err;
      }
    }

    // --- Step: fetch_info ---
    let displayPhone: string | null = null;
    let displayName: string | null = null;
    let qualityRating: string | null = null;
    if (!this.isDone(steps, 'fetch_info')) {
      try {
        const info = await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
        displayPhone = info.display_phone_number ?? null;
        displayName = info.verified_name ?? null;
        qualityRating = info.quality_rating ?? null;
        await this.updateAttempt(attempt.id, {
          exchangeSteps: this.markStep(steps, 'fetch_info', 'done'),
        });
        steps.fetch_info = { status: 'done', at: new Date().toISOString() };
      } catch (err) {
        await this.failStep(attempt.id, steps, 'fetch_info', err);
        throw err;
      }
    }

    // --- Step: persist to Business ---
    if (!this.isDone(steps, 'persist')) {
      try {
        // 7.1: Set onboardingPath from the verified connection mode.
        const pathValue =
          verifiedMode === 'coexistence' ? 'COEXISTENCE' : 'NEW';
        await this.prisma.business.update({
          where: { id: attempt.businessId },
          data: {
            whatsappPhoneNumberId: phoneNumberId,
            whatsappWabaId: attempt.wabaId,
            // 1.7: Do NOT assign wabaId to whatsappBusinessId. The business
            // portfolio ID arrives via account_update webhook (Stage 6).
            whatsappBusinessId: null,
            whatsappTokenEnc: attempt.tokenEnc,
            whatsappDisplayPhone: displayPhone,
            whatsappDisplayName: displayName,
            whatsappMetaPinHash: pinHash,
            whatsappConnectedAt: new Date(),
            whatsappConnectionMode:
              verifiedMode === 'coexistence' ? 'COEXISTENCE' : 'FULL_MIGRATION',
            onboardingPath: pathValue as 'NEW' | 'COEXISTENCE' | 'MIGRATION',
          },
        });

        // Stage 3 dual-write: also persist to WhatsappAccount + PhoneNumber.
        if (attempt.wabaId && attempt.tokenEnc) {
          const connMode =
            verifiedMode === 'coexistence' ? 'COEXISTENCE' : 'FULL_MIGRATION';
          const wa = await this.prisma.whatsappAccount.upsert({
            where: { wabaId: attempt.wabaId },
            create: {
              businessId: attempt.businessId,
              wabaId: attempt.wabaId,
              tokenEnc: attempt.tokenEnc,
              connectionMode: connMode as 'COEXISTENCE' | 'FULL_MIGRATION',
              subscribedAt: new Date(),
            },
            update: {
              tokenEnc: attempt.tokenEnc,
              connectionMode: connMode as 'COEXISTENCE' | 'FULL_MIGRATION',
            },
          });
          await this.prisma.phoneNumber.upsert({
            where: { phoneNumberId },
            create: {
              whatsappAccountId: wa.id,
              phoneNumberId,
              displayPhone: displayPhone,
              displayName: displayName,
              metaPinHash: pinHash,
              isPrimary: true,
              connectedAt: new Date(),
            },
            update: {
              displayPhone: displayPhone,
              displayName: displayName,
              metaPinHash: pinHash,
              connectedAt: new Date(),
            },
          });
        }

        await this.status.invalidateCache(attempt.businessId);
        void this.redis.sadd(CATALOG_DIRTY_SET_KEY, attempt.businessId).catch(() => {});

        await this.updateAttempt(attempt.id, {
          exchangeSteps: this.markStep(steps, 'persist', 'done'),
          completedAt: new Date(),
        });

        // Increment the onboarding cap counter.
        await this.incrementOnboardingCount();

        // 2.3: For coexistence onboardings, kick off the one-shot smb_app_data
        // sync (contacts + history). Must happen within 24h of onboarding.
        if (verifiedMode === 'coexistence' && this.coexistence) {
          try {
            await this.coexistence.initSync(attempt.businessId, phoneNumberId);
          } catch (syncErr) {
            this.logger.error(
              `Coexistence sync init failed for business=${attempt.businessId}: ${(syncErr as Error).message}`,
            );
          }
        }

        // 7.3: Embedded Signup completion writes WA_CONNECTED.
        await this.stateMachine.transition(attempt.businessId, 'WA_CONNECTED');

        // 7.4: Auto-promote to LIVE if setup fee was already paid (out-of-order
        // Flutterwave webhook arrived before ES completion).
        const bizAfter = await this.prisma.business.findUniqueOrThrow({
          where: { id: attempt.businessId },
          select: { setupFeePaidAt: true, isLive: true },
        });
        if (bizAfter.setupFeePaidAt && !bizAfter.isLive) {
          await this.stateMachine.transition(attempt.businessId, 'LIVE');
          await this.prisma.business.update({
            where: { id: attempt.businessId },
            data: { isLive: true },
          });
          this.logger.log(
            `Auto-promoted business=${attempt.businessId} to LIVE (setup fee was already paid)`,
          );
        }

        this.logger.log(
          `Onboarding complete attempt=${attempt.id} business=${attempt.businessId} mode=${verifiedMode} phone=${phoneNumberId}`,
        );
      } catch (err) {
        await this.failStep(attempt.id, steps, 'persist', err);
        throw err;
      }
    }

    return {
      success: true,
      phoneNumber: displayPhone,
      displayName,
      qualityRating,
      attemptId: attempt.id,
      resumed,
    };
  }

  // ---------------------------------------------------------------------------
  // 1.8 Registration deadline tracking
  // ---------------------------------------------------------------------------

  /**
   * Find attempts where the number has not been registered and the ES
   * completion is approaching the 14-day deadline. Called by a cron/scheduler.
   */
  async getOverdueRegistrations(): Promise<
    Array<{ id: string; businessId: string; esCompletedAt: Date; daysElapsed: number }>
  > {
    const warningThreshold = new Date();
    warningThreshold.setDate(warningThreshold.getDate() - REGISTRATION_WARNING_DAYS);

    const attempts = await this.prisma.onboardingAttempt.findMany({
      where: {
        completedAt: null,
        esCompletedAt: { not: null, lte: warningThreshold },
        tokenEnc: { not: null },
      },
      select: { id: true, businessId: true, esCompletedAt: true, exchangeSteps: true },
    });

    return attempts
      .filter((a) => {
        const steps = (a.exchangeSteps ?? {}) as ExchangeSteps;
        return !this.isDone(steps, 'register');
      })
      .map((a) => ({
        id: a.id,
        businessId: a.businessId,
        esCompletedAt: a.esCompletedAt!,
        daysElapsed: Math.floor(
          (Date.now() - a.esCompletedAt!.getTime()) / (1000 * 60 * 60 * 24),
        ),
      }));
  }

  /**
   * Mark an attempt as expired (past 14-day registration deadline).
   */
  async expireAttempt(attemptId: string): Promise<void> {
    await this.prisma.onboardingAttempt.update({
      where: { id: attemptId },
      data: {
        lastError: `Registration deadline expired (${REGISTRATION_DEADLINE_DAYS} days).`,
        completedAt: new Date(),
      },
    });
  }

  // ---------------------------------------------------------------------------
  // 1.9 Onboarding cap
  // ---------------------------------------------------------------------------

  private async enforceOnboardingCap(): Promise<void> {
    const count = await this.getOnboardingCount();
    const isVerified = await this.redis.get('platform:meta_verified');
    const cap = isVerified === '1' ? ONBOARDING_CAP_VERIFIED : ONBOARDING_CAP_DEFAULT;

    if (count >= cap) {
      throw new ConflictException(
        `We've reached the maximum number of new business connections this week (${cap}). ` +
          'This limit resets every 7 days. Please try again later, or contact support.',
      );
    }
  }

  private async getOnboardingCount(): Promise<number> {
    const raw = await this.redis.get(ONBOARDING_CAP_KEY);
    return raw ? parseInt(raw, 10) : 0;
  }

  private async incrementOnboardingCount(): Promise<void> {
    const exists = await this.redis.exists(ONBOARDING_CAP_KEY);
    if (exists) {
      await this.redis.incr(ONBOARDING_CAP_KEY);
    } else {
      await this.redis.set(ONBOARDING_CAP_KEY, '1', 'EX', ONBOARDING_CAP_WINDOW_S);
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private isDone(steps: ExchangeSteps, step: StepName): boolean {
    return steps[step]?.status === 'done';
  }

  private markStep(
    steps: ExchangeSteps,
    step: StepName,
    status: 'done' | 'failed',
    error?: string,
  ): Prisma.InputJsonValue {
    return {
      ...steps,
      [step]: {
        status,
        at: new Date().toISOString(),
        ...(error ? { error } : {}),
      },
    } as unknown as Prisma.InputJsonValue;
  }

  private async updateAttempt(
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.prisma.onboardingAttempt.update({
      where: { id },
      data: data as Prisma.OnboardingAttemptUpdateInput,
    });
  }

  private async failStep(
    attemptId: string,
    steps: ExchangeSteps,
    step: StepName,
    err: unknown,
  ): Promise<void> {
    const errorMsg = err instanceof Error ? err.message : String(err);
    try {
      await this.updateAttempt(attemptId, {
        exchangeSteps: this.markStep(steps, step, 'failed', errorMsg),
        lastError: `${step}: ${errorMsg}`,
      });
    } catch {
      // Don't let a DB write failure mask the original error.
    }
  }
}
