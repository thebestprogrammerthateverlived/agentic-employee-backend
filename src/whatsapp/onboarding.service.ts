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
import { ConfigService } from '@nestjs/config';
import { randomInt, randomUUID } from 'node:crypto';

import { Prisma } from '../generated/prisma/client';
import { EnvConfig } from '../common/config/env.config';
import { EncryptionService } from '../common/services/encryption.service';
import { OnboardingStateMachineService } from '../common/services/onboarding-state-machine.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { CATALOG_DIRTY_SET_KEY } from '../catalog/catalog-dirty';
import { CoexistenceService } from './coexistence/coexistence.service';
import { MetaGraphService, type MetaPhoneNumberInfo } from './meta-graph.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';
import { WhatsappStatusService } from './whatsapp-status.service';
import { OnboardingStepDto } from './dto/onboarding-step.dto';
import { facebookSessionSteps, isEmbeddedSignupConsent } from './facebook-connect-session';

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
  phoneNumber?: string | null;
  displayName?: string | null;
  qualityRating?: string | null;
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

type ActivationAttempt = {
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
  completedAt?: Date | null;
  esCompletedAt?: Date | null;
  esVersion?: string;
  steps?: Prisma.JsonValue;
  lastError?: string | null;
};

const ONBOARDING_CAP_KEY = 'onboarding:cap:count';
const ONBOARDING_CAP_WINDOW_S = 7 * 24 * 60 * 60; // 7 days
const ONBOARDING_CAP_RECEIPT_PREFIX = 'onboarding:cap:counted:';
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
    _credResolver: WhatsappCredentialResolver,
    private readonly stateMachine: OnboardingStateMachineService,
    @Optional()
    @Inject(forwardRef(() => CoexistenceService))
    private readonly coexistence?: CoexistenceService,
    private readonly config?: ConfigService<EnvConfig, true>,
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
    return this.withActivationLock(businessId, () => this.exchangeLocked(businessId, dto));
  }

  private async exchangeLocked(
    businessId: string,
    dto: { code: string; phoneNumberId?: string; wabaId: string; mode?: string },
  ): Promise<ExchangeResult> {
    const requestedMode = (dto.mode ?? 'full_migration') as 'coexistence' | 'full_migration';

    // Exchange always starts with the one-time code from this request. Reuse
    // only a token-free v4 session row; an old token belongs to an earlier
    // consent and must remain untouched until a new attempt has its own token.
    const latestAttempt = await this.findLatestAttempt(businessId);
    let attempt = latestAttempt && this.isPendingSessionAttempt(latestAttempt)
      ? latestAttempt
      : null;

    await this.enforceOnboardingCap();

    // An exchange request always carries a new one-time OAuth code. Do not
    // silently reuse a token from an older, failed attempt.
    const { accessToken } = await this.meta.exchangeCodeForToken(dto.code);
    const tokenEnc = this.encryption.encrypt(accessToken);
    if (attempt) {
      attempt = await this.prisma.onboardingAttempt.update({
        where: { id: attempt.id },
        data: {
          tokenEnc,
          wabaId: dto.wabaId,
          phoneNumberId: dto.phoneNumberId ?? null,
          requestedMode,
          verifiedMode: null,
          completedAt: null,
          esCompletedAt: new Date(),
          exchangeSteps: this.markStep({}, 'token_exchange', 'done'),
        },
      });
    } else {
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

    // A newer special-flow authorization also retires completed Facebook
    // consents; keep their original completion timestamp for audit/history.
    await this.prisma.onboardingAttempt.updateMany({
      where: { businessId, esVersion: 'flb', id: { not: attempt.id } },
      data: { lastError: 'Superseded by a newer Embedded Signup authorization.' },
    });

    // The new token is durable now. Retire earlier incomplete authorizations
    // so stale attempts cannot reappear as resumable or overdue registrations;
    // their token and session metadata remain available for audit.
    try {
      await this.prisma.onboardingAttempt.updateMany({
        where: {
          businessId,
          completedAt: null,
          id: { not: attempt.id },
        },
        data: {
          completedAt: new Date(),
          lastError: 'Superseded by a newer Embedded Signup authorization.',
        },
      });
    } catch (err) {
      this.logger.warn(`Could not retire older onboarding attempts: ${(err as Error).message}`);
    }

    // Now run remaining steps. Token is safe in the DB.
    return this.runRemainingStepsLocked(attempt, false);
  }

  /**
   * Resume an incomplete onboarding. Called from POST /resume or from the
   * dashboard "Finish setup" button.
   */
  async resume(businessId: string): Promise<ExchangeResult> {
    return this.runActivation(businessId, async () => {
      const attempt = await this.findLatestAuthorization(businessId);

      if (!attempt || !this.canResumeAttempt(attempt)) {
        throw new NotFoundException('No incomplete onboarding found for this business.');
      }

      if (!attempt.tokenEnc) {
        throw new BadRequestException(
          'This onboarding attempt has no saved token. The seller must restart Embedded Signup.',
        );
      }

      return { attempt, resumed: true };
    });
  }

  /**
   * Check if there's an incomplete attempt that can be resumed.
   */
  async getIncompleteAttempt(businessId: string) {
    const attempt = await this.findLatestAuthorization(businessId);
    if (!attempt || !this.canResumeAttempt(attempt)) return null;
    return {
      id: attempt.id,
      createdAt: attempt.createdAt,
      currentStep: attempt.currentStep,
      exchangeSteps: attempt.exchangeSteps,
      esCompletedAt: attempt.esCompletedAt,
      lastError: attempt.lastError,
    };
  }

  private async findLatestAttempt(businessId: string) {
    return this.prisma.onboardingAttempt.findFirst({
      where: { businessId },
      orderBy: { createdAt: 'desc' },
    });
  }

  private async findLatestAuthorization(businessId: string) {
    // A new popup/session log must not hide the previous saved authorization
    // before its replacement token has actually been exchanged and saved.
    return this.prisma.onboardingAttempt.findFirst({
      where: { businessId, tokenEnc: { not: null }, wabaId: { not: null } },
      orderBy: { createdAt: 'desc' },
    });
  }

  private canResumeAttempt(attempt: {
    completedAt?: Date | null;
    tokenEnc?: string | null;
    wabaId?: string | null;
    exchangeSteps?: Prisma.JsonValue;
    steps?: Prisma.JsonValue;
    lastError?: string | null;
  }): boolean {
    if (!attempt.tokenEnc || !attempt.wabaId) return false;
    if (attempt.lastError?.startsWith('Superseded by ')) return false;
    const sessionEvents = Array.isArray(attempt.steps) ? attempt.steps : [];
    if (
      sessionEvents.some(
        (event) =>
          event &&
          typeof event === 'object' &&
          'event' in event &&
          (event.event === 'CANCEL' || event.event === 'ERROR'),
      )
    ) {
      return false;
    }
    if (!attempt.completedAt) return true;
    const steps = (attempt.exchangeSteps ?? {}) as ExchangeSteps;
    return steps.persist?.status === 'failed';
  }

  private isPendingSessionAttempt(attempt: {
    esVersion?: string | null;
    completedAt?: Date | null;
    tokenEnc?: string | null;
    steps?: Prisma.JsonValue;
  }): boolean {
    if (attempt.esVersion !== 'v4' || attempt.completedAt || attempt.tokenEnc) return false;
    const sessionEvents = Array.isArray(attempt.steps) ? attempt.steps : [];
    return !sessionEvents.some(
      (event) =>
        event &&
        typeof event === 'object' &&
        'event' in event &&
        (event.event === 'CANCEL' || event.event === 'ERROR'),
    );
  }

  // ---------------------------------------------------------------------------
  // Core step runner
  // ---------------------------------------------------------------------------

  /** Shared by selection, generic recovery, and both authorization exchanges. */
  async withActivationLock<T>(businessId: string, action: () => Promise<T>): Promise<T> {
    const key = `whatsapp:facebook-activation:${businessId}`;
    const claim = randomUUID();
    if (!(await this.redis.set(key, claim, 'EX', 300, 'NX'))) {
      throw new ConflictException('A WhatsApp connection is being activated. Please wait and refresh.');
    }
    try {
      return await action();
    } finally {
      await this.redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
        1, key, claim,
      ).catch(() => undefined);
    }
  }

  /** FINISH may arrive before selection or after activation; it never selects a phone. */
  async recordFacebookCompletion(businessId: string, dto: OnboardingStepDto): Promise<void> {
    return this.withActivationLock(businessId, async () => {
      const consent = await this.prisma.onboardingAttempt.findFirst({
        where: { businessId, esVersion: 'flb', tokenEnc: { not: null } },
        orderBy: { createdAt: 'desc' },
      });
      if (!consent || !consent.tokenEnc) throw new NotFoundException('Facebook signup authorization not found.');
      if (consent.id !== dto.attemptId || consent.lastError?.startsWith('Superseded by ')) {
        throw new ConflictException('This Facebook signup authorization has been replaced. Please reconnect.');
      }
      const metadata = facebookSessionSteps(consent.exchangeSteps);
      if (!isEmbeddedSignupConsent(consent.exchangeSteps) || !dto.clientSessionId || metadata.token_exchange?.clientSessionId !== dto.clientSessionId || !dto.sessionData) {
        throw new BadRequestException('This completion does not match the saved Facebook signup session.');
      }
      const completion = dto.sessionData;
      const saved = metadata.embedded_signup_completion;
      if (saved) {
        if (saved.event !== completion.event || saved.wabaId !== completion.wabaId || saved.phoneNumberId !== completion.phoneNumberId) {
          throw new ConflictException('This signup session already has different completion details.');
        }
        await this.tryFacebookCoexistenceSync(consent);
        return;
      }
      const accessToken = this.encryption.decrypt(consent.tokenEnc);
      const wabas = await this.meta.getEmbeddedSignupWhatsappAccounts(accessToken);
      if (!wabas.some(waba => waba.wabaId === completion.wabaId)) {
        throw new BadRequestException('This WhatsApp account is not available in the saved Facebook authorization.');
      }
      if (completion.phoneNumberId) {
        const phones = await this.meta.getPhoneNumbersForWaba(completion.wabaId, accessToken);
        if (!phones.some(phone => phone.id === completion.phoneNumberId)) {
          throw new BadRequestException('This phone number does not belong to the completed WhatsApp account.');
        }
        await this.assertAssetOwnership(this.prisma, businessId, completion.wabaId, completion.phoneNumberId);
      }
      const at = new Date();
      const updated = await this.prisma.onboardingAttempt.update({
        where: { id: consent.id },
        data: {
          esCompletedAt: at,
          exchangeSteps: {
            ...consent.exchangeSteps as Prisma.JsonObject,
            embedded_signup_completion: {
              event: completion.event, wabaId: completion.wabaId,
              ...(completion.phoneNumberId ? { phoneNumberId: completion.phoneNumberId } : {}),
              at: at.toISOString(),
            },
          },
        },
      });
      await this.tryFacebookCoexistenceSync(updated);
    });
  }

  /** Called only while holding the business activation lease, after durable persistence. */
  private async tryFacebookCoexistenceSync(consent: ActivationAttempt): Promise<void> {
    const completion = facebookSessionSteps(consent.exchangeSteps).embedded_signup_completion;
    if (!this.coexistence || !isEmbeddedSignupConsent(consent.exchangeSteps) || completion?.event !== 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' || !completion.phoneNumberId || !consent.tokenEnc) return;
    const completedAt = new Date(completion.at);
    const elapsed = Date.now() - completedAt.getTime();
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 24 * 60 * 60 * 1000) return;
    try {
      const business = await this.prisma.business.findUnique({
        where: { id: consent.businessId }, select: { whatsappWabaId: true, whatsappPhoneNumberId: true },
      });
      if (business?.whatsappWabaId !== completion.wabaId || business.whatsappPhoneNumberId !== completion.phoneNumberId) return;
      let selection = consent;
      if (selection.wabaId !== completion.wabaId || selection.phoneNumberId !== completion.phoneNumberId || (selection.exchangeSteps as any)?.persist?.status !== 'done') {
        const activation = await this.prisma.onboardingAttempt.findFirst({
          where: { businessId: consent.businessId, esVersion: 'flb_activation', tokenEnc: consent.tokenEnc, wabaId: completion.wabaId, phoneNumberId: completion.phoneNumberId, completedAt: { not: null } },
          orderBy: { createdAt: 'desc' },
        });
        if (!activation || !Array.isArray(activation.steps) || !activation.steps.some(event => event && typeof event === 'object' && !Array.isArray(event) && event.event === 'FACEBOOK_AUTHORIZATION' && event.attemptId === consent.id) || (activation.exchangeSteps as any)?.persist?.status !== 'done') return;
        selection = activation;
      }
      const phone = await this.prisma.phoneNumber.findUnique({
        where: { phoneNumberId: completion.phoneNumberId }, include: { whatsappAccount: true },
      });
      if (!phone || phone.whatsappAccount.businessId !== consent.businessId || phone.whatsappAccount.wabaId !== completion.wabaId || phone.whatsappAccount.tokenEnc !== consent.tokenEnc) return;
      const existingSync = await this.prisma.coexistenceSync.findFirst({
        where: { businessId: consent.businessId, phoneNumberId: completion.phoneNumberId, createdAt: { gte: completedAt } }, select: { id: true },
      });
      if (existingSync) return;
      const info = await this.meta.getPhoneNumberInfo(completion.phoneNumberId, this.encryption.decrypt(consent.tokenEnc));
      if (info.is_on_biz_app !== true || info.platform_type !== 'CLOUD_API') return;
      await this.coexistence.initSync(consent.businessId, completion.phoneNumberId, completedAt);
    } catch {
      // History is best-effort; preserve the connected phone and durable FINISH.
      this.logger.warn(`Could not initialize Facebook signup history sync for business=${consent.businessId}`);
    }
  }

  async runActivation(
    businessId: string,
    select: () => Promise<{ attempt: ActivationAttempt; resumed: boolean }>,
  ): Promise<ExchangeResult> {
    return this.withActivationLock(businessId, async () => {
      const { attempt, resumed } = await select();
      return this.runRemainingStepsLocked(attempt, resumed);
    });
  }

  async runRemainingSteps(attempt: ActivationAttempt, resumed: boolean): Promise<ExchangeResult> {
    // Capture identity before acquiring the lease: a caller may hold an old row.
    const expected = { ...attempt };
    return this.runActivation(expected.businessId, async () => {
      const current = await this.prisma.onboardingAttempt.findFirst({
        where: { id: expected.id, businessId: expected.businessId },
      });
      if (!current || ['tokenEnc', 'wabaId', 'phoneNumberId', 'requestedMode'].some(
        key => current[key as keyof typeof current] !== expected[key as keyof ActivationAttempt],
      )) {
        throw new ConflictException('This WhatsApp selection has changed. Please refresh.');
      }
      return { attempt: current, resumed };
    });
  }

  private async runRemainingStepsLocked(
    attempt: ActivationAttempt,
    resumed: boolean,
  ): Promise<ExchangeResult> {
    if (!attempt.tokenEnc || !attempt.wabaId) {
      throw new BadRequestException('Attempt is missing token or WABA ID.');
    }

    const accessToken = this.encryption.decrypt(attempt.tokenEnc);
    const steps = (attempt.exchangeSteps ?? {}) as ExchangeSteps;
    let phoneNumberId = attempt.phoneNumberId;
    const requestedMode = (attempt.requestedMode ?? 'full_migration') as 'coexistence' | 'full_migration';
    const isFacebook = attempt.esVersion === 'flb' || attempt.esVersion === 'flb_activation';

    if (attempt.lastError?.startsWith('Superseded by ')) {
      throw new ConflictException('This authorization has been replaced. Please reconnect.');
    }
    const consentEvent = Array.isArray(attempt.steps) ? attempt.steps.find(event =>
      event && typeof event === 'object' && !Array.isArray(event) && event.event === 'FACEBOOK_AUTHORIZATION',
    ) : undefined;
    const consentId = attempt.esVersion === 'flb' ? attempt.id :
      consentEvent && typeof consentEvent === 'object' && !Array.isArray(consentEvent) && typeof consentEvent.attemptId === 'string'
        ? consentEvent.attemptId : undefined;
    // Validate before even marking resolve_phone complete on a retired consent.
    if (isFacebook) await this.assertFacebookConsent(this.prisma, attempt.businessId, attempt.tokenEnc, consentId);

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

    const existingPhone = await this.assertAssetOwnership(this.prisma, attempt.businessId, attempt.wabaId, phoneNumberId);
    const existingBusiness = await this.prisma.business.findUnique({
      where: { id: attempt.businessId },
      select: { whatsappPhoneNumberId: true, whatsappMetaPinHash: true },
    });
    let livePhoneInfo: MetaPhoneNumberInfo | null = null;
    if (isFacebook) {
      await this.assertFacebookConsent(this.prisma, attempt.businessId, attempt.tokenEnc, consentId);
      if (isEmbeddedSignupConsent(attempt.exchangeSteps)) {
        const wabas = await this.meta.getEmbeddedSignupWhatsappAccounts(accessToken);
        if (!wabas.some(waba => waba.wabaId === attempt.wabaId)) {
          throw new BadRequestException('This WhatsApp account is no longer in the saved Facebook signup authorization.');
        }
      }
      const authorizedPhones = await this.meta.getPhoneNumbersForWaba(attempt.wabaId, accessToken);
      if (!authorizedPhones.some((phone) => phone.id === phoneNumberId)) {
        throw new BadRequestException('This number is no longer on the selected WhatsApp account. Please refresh Facebook Connect.');
      }
      livePhoneInfo = await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
      // Ordinary Facebook consent can reconnect an existing coexistence number;
      // onboarding a Business App number itself requires special Embedded Signup.
      // https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users
      if (livePhoneInfo.is_on_biz_app && livePhoneInfo.platform_type !== 'CLOUD_API') {
        throw new BadRequestException('Connect this WhatsApp Business App number using the Business App Embedded Signup option first.');
      }
      if (requestedMode === 'coexistence' && !livePhoneInfo.is_on_biz_app) {
        throw new BadRequestException('This number is not connected in Business App coexistence mode.');
      }
    }

    // --- Step: verify_mode ---
    let verifiedMode = attempt.verifiedMode ?? requestedMode;
    if (!this.isDone(steps, 'verify_mode')) {
      try {
        const info = livePhoneInfo ?? await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
        livePhoneInfo = info;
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
    const previousPinHash = existingPhone?.metaPinHash ??
      (existingBusiness?.whatsappPhoneNumberId === phoneNumberId ? existingBusiness.whatsappMetaPinHash : null);
    let pinHash = attempt.pinHash ?? previousPinHash;
    if (!this.isDone(steps, 'register')) {
      try {
        if (verifiedMode === 'full_migration') {
          livePhoneInfo ??= await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
          // A live CONNECTED number is already registered. Reauthorization must
          // not replace its PIN or claim that a newly generated PIN was applied.
          if (livePhoneInfo.status !== 'CONNECTED' || livePhoneInfo.platform_type !== 'CLOUD_API') {
            const pin = randomInt(0, 1_000_000).toString().padStart(6, '0');
            try {
              await this.meta.registerPhoneNumber(phoneNumberId, pin, accessToken);
              pinHash = this.status.hashPin(pin);
            } catch (regErr) {
              const message = (regErr as Error).message ?? '';
              if (!message.includes('already registered') && !message.includes('already_registered')) throw regErr;
              const freshInfo = await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
              if (freshInfo.status !== 'CONNECTED' || freshInfo.platform_type !== 'CLOUD_API') throw regErr;
              pinHash = previousPinHash;
            }
          }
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
    let displayPhone: string | null = steps.fetch_info?.phoneNumber ?? null;
    let displayName: string | null = steps.fetch_info?.displayName ?? null;
    let qualityRating: string | null = steps.fetch_info?.qualityRating ?? null;
    // Older attempts stored only a done marker. Refresh their identity using
    // this exact phone's token; a missing display name is a legitimate value.
    if (!this.isDone(steps, 'fetch_info') || !Object.prototype.hasOwnProperty.call(steps.fetch_info, 'phoneNumber')) {
      try {
        const info = await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
        displayPhone = info.display_phone_number ?? null;
        displayName = info.verified_name ?? null;
        qualityRating = info.quality_rating ?? null;
        await this.updateAttempt(attempt.id, {
          exchangeSteps: this.markStep(steps, 'fetch_info', 'done', undefined, {
            phoneNumber: displayPhone,
            displayName,
            qualityRating,
          }),
        });
        steps.fetch_info = {
          status: 'done',
          at: new Date().toISOString(),
          phoneNumber: displayPhone,
          displayName,
          qualityRating,
        };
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
        await this.prisma.$transaction(async (tx) => {
          if (isFacebook) await this.assertFacebookConsent(tx, attempt.businessId, attempt.tokenEnc!, consentId);
          await this.assertAssetOwnership(tx, attempt.businessId, attempt.wabaId!, phoneNumberId!);
          await tx.business.update({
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
          const wa = await tx.whatsappAccount.upsert({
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
          await tx.phoneNumber.updateMany({
            where: { whatsappAccount: { businessId: attempt.businessId }, isPrimary: true },
            data: { isPrimary: false },
          });
          await tx.phoneNumber.upsert({
            where: { phoneNumberId },
            create: {
              whatsappAccountId: wa.id,
              phoneNumberId,
              displayPhone: displayPhone,
              displayName: displayName,
              metaPinHash: pinHash,
              qualityRating,
              isPrimary: true,
              connectedAt: new Date(),
            },
            update: {
              whatsappAccountId: wa.id,
              isPrimary: true,
              displayPhone: displayPhone,
              displayName: displayName,
              metaPinHash: pinHash,
              qualityRating,
              connectedAt: new Date(),
            },
          });
        }
        }, { isolationLevel: 'Serializable' });

        await this.status.invalidateCache(attempt.businessId);
        void this.redis.sadd(CATALOG_DIRTY_SET_KEY, attempt.businessId).catch(() => {});
      } catch (err) {
        await this.failStep(attempt.id, steps, 'persist', err);
        throw err;
      }
    }

    // Finalization is deliberately retried even when the persist step already
    // says done: older releases wrote that marker before state transitions.
    let completionClaimed = false;
    try {
      const bizAfter = await this.prisma.business.findUniqueOrThrow({
        where: { id: attempt.businessId },
        select: { setupFeePaidAt: true, isLive: true, onboardingStatus: true },
      });
      if (!bizAfter.isLive && bizAfter.onboardingStatus !== 'LIVE') {
        await this.stateMachine.transition(attempt.businessId, 'WA_CONNECTED');
      }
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

      const completion = await this.prisma.onboardingAttempt.updateMany({
        where: {
          id: attempt.id,
          businessId: attempt.businessId,
          completedAt: attempt.completedAt ?? null,
        },
        data: {
          exchangeSteps: this.markStep(steps, 'persist', 'done'),
          completedAt: new Date(),
          lastError: null,
        },
      });
      completionClaimed = completion.count === 1;
    } catch (err) {
      await this.failStep(attempt.id, steps, 'persist', err);
      throw err;
    }

    // This counter is an optional local protection only. Meta's own limits
    // remain authoritative; a Redis outage cannot undo a committed connection.
    try {
      if (completionClaimed) await this.incrementOnboardingCount(attempt.id);
    } catch (err) {
      this.logger.warn(`Could not record onboarding quota count: ${(err as Error).message}`);
    }

    // Coexistence history sync is best-effort and happens after connection state
    // is durably finalized.
    if (completionClaimed && !isFacebook && verifiedMode === 'coexistence' && this.coexistence) {
      try {
        const existingSync = await this.prisma.coexistenceSync.findFirst({
          where: {
            businessId: attempt.businessId,
            phoneNumberId,
            ...(attempt.esCompletedAt ? { createdAt: { gte: attempt.esCompletedAt } } : {}),
          },
          select: { id: true },
        });
        if (!existingSync) await this.coexistence.initSync(attempt.businessId, phoneNumberId);
      } catch (syncErr) {
        this.logger.error(
          `Coexistence sync init failed for business=${attempt.businessId}: ${(syncErr as Error).message}`,
        );
      }
    }
    if (isFacebook && consentId) {
      const consent = await this.prisma.onboardingAttempt.findFirst({ where: { id: consentId, businessId: attempt.businessId, esVersion: 'flb' } });
      if (consent) await this.tryFacebookCoexistenceSync(consent);
    }

    this.logger.log(
      `Onboarding complete attempt=${attempt.id} business=${attempt.businessId} mode=${verifiedMode} phone=${phoneNumberId}`,
    );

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

  async enforceOnboardingCap(): Promise<void> {
    const cap = this.config?.get('WHATSAPP_ONBOARDING_WEEKLY_LIMIT', { infer: true }) ?? 0;
    if (cap === 0) return;
    const count = await this.getOnboardingCount();

    if (count >= cap) {
      throw new ConflictException(
        `We've reached the weekly WhatsApp connection limit set by the platform operator (${cap}). ` +
          'This limit resets every 7 days. Please try again later, or contact support.',
      );
    }
  }

  private async getOnboardingCount(): Promise<number> {
    const raw = await this.redis.get(ONBOARDING_CAP_KEY);
    return raw ? parseInt(raw, 10) : 0;
  }

  private async incrementOnboardingCount(attemptId: string): Promise<void> {
    if ((this.config?.get('WHATSAPP_ONBOARDING_WEEKLY_LIMIT', { infer: true }) ?? 0) === 0) {
      return;
    }
    const receiptKey = `${ONBOARDING_CAP_RECEIPT_PREFIX}${attemptId}`;
    await this.redis.eval(
      `if redis.call('SET', KEYS[2], '1', 'EX', ARGV[1], 'NX') then
         if redis.call('EXISTS', KEYS[1]) == 1 then
           redis.call('INCR', KEYS[1])
         else
           redis.call('SET', KEYS[1], '1', 'EX', ARGV[1])
         end
         return 1
       end
       return 0`,
      2,
      ONBOARDING_CAP_KEY,
      receiptKey,
      String(ONBOARDING_CAP_WINDOW_S),
    );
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
    details?: Pick<StepRecord, 'phoneNumber' | 'displayName' | 'qualityRating'>,
  ): Prisma.InputJsonValue {
    return {
      ...steps,
      [step]: {
        status,
        at: new Date().toISOString(),
        ...(error ? { error } : {}),
        ...(details ?? {}),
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
        ...(step === 'persist' ? { completedAt: null } : {}),
      });
    } catch {
      // Don't let a DB write failure mask the original error.
    }
  }
  private async assertAssetOwnership(
    client: Pick<Prisma.TransactionClient, 'whatsappAccount' | 'phoneNumber' | 'business'>,
    businessId: string,
    wabaId: string,
    phoneNumberId: string,
  ) {
    const account = await client.whatsappAccount.findUnique({ where: { wabaId }, select: { businessId: true } });
    if (account && account.businessId !== businessId) {
      throw new ConflictException('This WhatsApp account is already connected to another business.');
    }
    const phone = await client.phoneNumber.findUnique({
      where: { phoneNumberId },
      select: { metaPinHash: true, whatsappAccount: { select: { businessId: true } } },
    });
    if (phone && phone.whatsappAccount.businessId !== businessId) {
      throw new ConflictException('This number is already connected to another business.');
    }
    const legacyWabaOwner = await client.business.findFirst({
      where: { whatsappWabaId: wabaId, id: { not: businessId } }, select: { id: true },
    });
    const legacyPhoneOwner = await client.business.findUnique({ where: { whatsappPhoneNumberId: phoneNumberId }, select: { id: true } });
    if (legacyWabaOwner || (legacyPhoneOwner && legacyPhoneOwner.id !== businessId)) {
      throw new ConflictException('This WhatsApp account or number is already connected to another business.');
    }
    return phone;
  }

  private async assertFacebookConsent(
    client: Pick<Prisma.TransactionClient, 'onboardingAttempt'>,
    businessId: string,
    tokenEnc: string,
    consentId?: string,
  ): Promise<void> {
    const consent = await client.onboardingAttempt.findFirst({
      where: { businessId, esVersion: 'flb', tokenEnc: { not: null } },
      orderBy: { createdAt: 'desc' }, select: { id: true, tokenEnc: true, lastError: true },
    });
    if (!consent || consent.tokenEnc !== tokenEnc || consent.lastError?.startsWith('Superseded by ') || (consentId && consent.id !== consentId)) {
      throw new ConflictException('This Facebook authorization has been replaced. Please refresh Facebook Connect.');
    }
  }

}
