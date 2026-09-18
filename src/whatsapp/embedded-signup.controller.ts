import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  UseGuards,
} from '@nestjs/common';
import { randomInt } from 'node:crypto';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { Prisma } from '../generated/prisma/client';
import { CATALOG_DIRTY_SET_KEY } from '../catalog/catalog-dirty';
import { EmbeddedSignupExchangeDto } from './dto/embedded-signup-exchange.dto';
import { OnboardingStepDto } from './dto/onboarding-step.dto';
import { MetaGraphService } from './meta-graph.service';
import { WhatsappStatusService } from './whatsapp-status.service';

/**
 * Embedded Signup server-side completion.
 *
 * Supports two modes:
 *   - full_migration (default): standard Cloud API onboarding — registers the
 *     phone number with a 2FA PIN and takes full control.
 *   - coexistence: the business keeps using the WhatsApp Business App on their
 *     phone alongside Cloud API. Phone registration is SKIPPED (already
 *     registered on the app). Throughput is fixed at 20 mps.
 *
 * Flow (after the frontend's FB.login → WA_EMBEDDED_SIGNUP FINISH event):
 *   1. Frontend POSTs { code, phoneNumberId?, wabaId, mode? } here (JWT auth).
 *   2. We exchange `code` for a long-lived Business Integration System User
 *      access token via Meta `oauth/access_token` (code TTL = 30s).
 *   3. If coexistence and phoneNumberId wasn't provided, resolve it from the WABA.
 *   4. Subscribe our app to the WABA so webhooks start flowing.
 *   5. (full_migration only) Register the phone number with a fresh random PIN.
 *   6. Fetch display fields.
 *   7. Persist the encrypted access token + ids on the Business row.
 */
@Controller('whatsapp/embedded-signup')
@UseGuards(JwtAuthGuard)
export class EmbeddedSignupController {
  private readonly logger = new Logger(EmbeddedSignupController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly meta: MetaGraphService,
    private readonly status: WhatsappStatusService,
    private readonly redis: RedisService,
  ) {}

  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  async exchange(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: EmbeddedSignupExchangeDto,
  ): Promise<{
    success: true;
    phoneNumber: string | null;
    displayName: string | null;
    qualityRating: string | null;
  }> {
    const mode = dto.mode ?? 'full_migration';

    // Refuse to overwrite an existing connection silently — the seller must
    // explicitly disconnect first.
    const existing = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { whatsappPhoneNumberId: true },
    });
    if (existing?.whatsappPhoneNumberId) {
      throw new BadRequestException(
        'WhatsApp is already connected for this business. Disconnect first to relink.',
      );
    }

    // 1. Exchange the code (30s TTL — short-circuits on Meta error).
    const { accessToken } = await this.meta.exchangeCodeForToken(dto.code);

    // 2. Resolve phoneNumberId. For coexistence the FINISH event only carries
    //    waba_id; we look up the phone number from the WABA.
    let phoneNumberId = dto.phoneNumberId;
    if (!phoneNumberId) {
      if (mode !== 'coexistence') {
        throw new BadRequestException(
          'phoneNumberId is required for full migration.',
        );
      }
      const phones = await this.meta.getPhoneNumbersForWaba(
        dto.wabaId,
        accessToken,
      );
      if (phones.length === 0) {
        throw new BadRequestException(
          'No phone numbers found on this WhatsApp Business Account.',
        );
      }
      phoneNumberId = phones[0].id;
    }

    // 3. Subscribe to webhooks. Done before register so we don't miss the
    //    first delivery if the seller sends a test message immediately.
    await this.meta.subscribeApp({ wabaId: dto.wabaId, accessToken });

    // 4. Register the phone number (full_migration only).
    //    Coexistence numbers are already registered on the WhatsApp Business App
    //    — calling register would fail or deregister the app.
    let pinHash: string | null = null;
    if (mode === 'full_migration') {
      const pin = randomInt(0, 1_000_000).toString().padStart(6, '0');
      await this.meta.registerPhoneNumber(phoneNumberId, pin, accessToken);
      pinHash = this.status.hashPin(pin);
    }

    // 5. Fetch display fields for the dashboard cache.
    const info = await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);

    // 6. Persist. Token encrypted via AES-256-GCM.
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        whatsappPhoneNumberId: phoneNumberId,
        whatsappWabaId: dto.wabaId,
        whatsappBusinessId: dto.wabaId,
        whatsappTokenEnc: this.encryption.encrypt(accessToken),
        whatsappDisplayPhone: info.display_phone_number ?? null,
        whatsappDisplayName: info.verified_name ?? null,
        whatsappMetaPinHash: pinHash,
        whatsappConnectedAt: new Date(),
        whatsappConnectionMode:
          mode === 'coexistence' ? 'COEXISTENCE' : 'FULL_MIGRATION',
      },
    });

    // 7. Prime the cache so the dashboard's next poll is instant + accurate.
    await this.status.invalidateCache(businessId);

    // 8. Flag catalog dirty for background push (fire-and-forget).
    void this.redis.sadd(CATALOG_DIRTY_SET_KEY, businessId).catch(() => {});

    this.logger.log(
      `Embedded Signup connected business=${businessId} mode=${mode} phone_number_id=${phoneNumberId} waba=${dto.wabaId}`,
    );

    return {
      success: true,
      phoneNumber: info.display_phone_number ?? null,
      displayName: info.verified_name ?? null,
      qualityRating: info.quality_rating ?? null,
    };
  }

  /**
   * POST /whatsapp/embedded-signup/step
   *
   * Fire-and-forget session logging. The frontend posts SUBMIT, PROGRESS,
   * CANCEL and ERROR events as the seller walks through the Embedded Signup
   * screens. In v4 these fire without opt-in; in v2 only CANCEL/ERROR are
   * posted. We append each event to the current OnboardingAttempt so we can
   * see where sellers drop out.
   */
  @Post('step')
  @HttpCode(HttpStatus.NO_CONTENT)
  async recordStep(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: OnboardingStepDto,
  ): Promise<void> {
    const stepEntry = {
      event: dto.event,
      currentStep: dto.currentStep,
      timestamp: new Date().toISOString(),
      ...(dto.errorMessage ? { errorMessage: dto.errorMessage } : {}),
    };

    // Find the most recent incomplete attempt for this business, or create one.
    let attempt = await this.prisma.onboardingAttempt.findFirst({
      where: { businessId, completedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true, steps: true },
    });

    if (!attempt) {
      attempt = await this.prisma.onboardingAttempt.create({
        data: {
          businessId,
          esVersion: 'v4',
          steps: [stepEntry],
          currentStep: dto.currentStep,
          ...(dto.event === 'ERROR' || dto.event === 'CANCEL'
            ? { lastError: dto.errorMessage ?? dto.event, completedAt: new Date() }
            : {}),
        },
        select: { id: true, steps: true },
      });
      return;
    }

    const existingSteps = Array.isArray(attempt.steps) ? attempt.steps : [];
    const updatedSteps = [
      ...(existingSteps as Prisma.JsonArray),
      stepEntry as unknown as Prisma.InputJsonValue,
    ] as Prisma.InputJsonValue;

    const isTerminal = dto.event === 'CANCEL' || dto.event === 'ERROR';
    await this.prisma.onboardingAttempt.update({
      where: { id: attempt.id },
      data: {
        steps: updatedSteps,
        currentStep: dto.currentStep,
        ...(isTerminal
          ? { lastError: dto.errorMessage ?? dto.event, completedAt: new Date() }
          : {}),
      },
    });
  }
}
