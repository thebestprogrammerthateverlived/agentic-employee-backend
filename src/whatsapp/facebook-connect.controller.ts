import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { FacebookConnectActivateDto } from './dto/facebook-connect-activate.dto';
import { FacebookConnectAuthorizeDto } from './dto/facebook-connect-authorize.dto';
import { FacebookConnectExchangeDto } from './dto/facebook-connect-exchange.dto';
import {
  FacebookConnectAddPhoneDto,
  FacebookConnectPhoneDto,
  FacebookConnectRequestCodeDto,
  FacebookConnectVerifyCodeDto,
} from './dto/facebook-connect-phone.dto';
import { MetaGraphService } from './meta-graph.service';
import { ExchangeResult, OnboardingService } from './onboarding.service';
import { facebookSessionSteps, isEmbeddedSignupConsent } from './facebook-connect-session';

interface SharedAsset {
  wabaId: string;
  wabaName: string;
  businessPortfolioId: string;
  businessPortfolioName: string;
  phoneNumbers: Array<{
    id: string;
    displayPhoneNumber: string | null;
    verificationStatus?: string;
    status?: string;
    platformType?: string;
    isOnBizApp?: boolean;
  }>;
}

interface ExchangeResponse {
  attemptId: string;
  assets: SharedAsset[];
}

@Controller('whatsapp/facebook-connect')
@UseGuards(JwtAuthGuard)
export class FacebookConnectController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly meta: MetaGraphService,
    private readonly encryption: EncryptionService,
    private readonly onboarding: OnboardingService,
  ) {}

  @Post('authorize')
  @HttpCode(HttpStatus.OK)
  async authorize(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: FacebookConnectAuthorizeDto,
  ): Promise<{ attemptId: string }> {
    return this.onboarding.withActivationLock(businessId, async () => {
      const existing = await this.prisma.onboardingAttempt.findFirst({
        where: {
          businessId, esVersion: 'flb',
          exchangeSteps: { path: ['token_exchange', 'clientSessionId'], equals: dto.clientSessionId },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) {
        // The launch ID is an idempotency key, never authority to resurrect consent.
        const current = await this.getConsent(businessId, existing.id);
        if (!isEmbeddedSignupConsent(current.exchangeSteps)) {
          throw new ConflictException('This Facebook signup session cannot be reused. Please reconnect.');
        }
        return { attemptId: current.id };
      }
      await this.onboarding.enforceOnboardingCap();
      const { accessToken } = await this.meta.exchangeCodeForToken(dto.code);
      const attempt = await this.saveConsent(businessId, accessToken, dto.clientSessionId);
      return { attemptId: attempt.id };
    });
  }

  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  async exchange(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: FacebookConnectExchangeDto,
  ): Promise<ExchangeResponse> {
    return this.onboarding.withActivationLock(businessId, async () => {
      await this.onboarding.enforceOnboardingCap();
      const { accessToken } = await this.meta.exchangeCodeForToken(dto.code);
      // Save the consent before discovery: permission/network failures remain recoverable.
      const attempt = await this.saveConsent(businessId, accessToken);
      return { attemptId: attempt.id, assets: await this.discoverAssets(accessToken) };
    });
  }

  @Post('activate')
  @HttpCode(HttpStatus.OK)
  async activate(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: FacebookConnectActivateDto,
  ): Promise<ExchangeResult> {
    return this.onboarding.runActivation(businessId, async () => {
      const { consent } = await this.authorizePhone(businessId, dto);
      await this.getConsent(businessId, dto.attemptId);
      let activation = consent.completedAt
        ? await this.prisma.onboardingAttempt.findFirst({
          where: { businessId, esVersion: 'flb_activation', tokenEnc: consent.tokenEnc, completedAt: null },
          orderBy: { createdAt: 'desc' },
        })
        : consent;
      if (activation?.esVersion === 'flb_activation') {
        const events = Array.isArray(activation.steps) ? activation.steps : [];
        if (!events.some(event => event && typeof event === 'object' && !Array.isArray(event) && event.event === 'FACEBOOK_AUTHORIZATION' && event.attemptId === consent.id)) activation = null;
      }
      const mode = dto.mode ?? 'full_migration';
      const changed = !activation || activation.wabaId !== dto.wabaId ||
        activation.phoneNumberId !== dto.phoneNumberId || activation.requestedMode !== mode;
      const data = {
        wabaId: dto.wabaId,
        phoneNumberId: dto.phoneNumberId,
        requestedMode: mode,
        ...(changed ? {
          verifiedMode: null, platformType: null, isOnBizApp: null, pinHash: null,
          lastError: null, esCompletedAt: consent.esCompletedAt ?? (isEmbeddedSignupConsent(consent.exchangeSteps) ? null : new Date()),
          exchangeSteps: {
            token_exchange: this.tokenExchangeStep(consent.exchangeSteps),
            ...(facebookSessionSteps(consent.exchangeSteps).embedded_signup_completion ? {
              embedded_signup_completion: { ...facebookSessionSteps(consent.exchangeSteps).embedded_signup_completion! },
            } : {}),
          },
        } : {}),
      };
      if (!activation) {
        activation = await this.prisma.onboardingAttempt.create({
          data: {
            businessId, esVersion: 'flb_activation', tokenEnc: consent.tokenEnc,
            steps: [{ event: 'FACEBOOK_AUTHORIZATION', attemptId: consent.id }],
            ...data,
          },
        });
      } else {
        activation = await this.prisma.onboardingAttempt.update({ where: { id: activation.id }, data });
      }
      return { attempt: activation, resumed: !changed };
    });
  }

  @Get('assets')
  async assets(
    @CurrentUser('businessId') businessId: string,
    @Query('attemptId') attemptId?: string,
  ): Promise<ExchangeResponse> {
    const consent = await this.getConsent(businessId, attemptId);
    return { attemptId: consent.id, assets: await this.discoverAssets(this.encryption.decrypt(consent.tokenEnc!), isEmbeddedSignupConsent(consent.exchangeSteps)) };
  }

  @Get('status')
  async status(
    @CurrentUser('businessId') businessId: string,
  ): Promise<{ hasIncomplete: boolean; attemptId: string | null; clientSessionId?: string }> {
    const consent = await this.prisma.onboardingAttempt.findFirst({
      where: { businessId, esVersion: 'flb', tokenEnc: { not: null } },
      orderBy: { createdAt: 'desc' },
    });
    if (consent?.lastError?.startsWith('Superseded by ')) return { hasIncomplete: false, attemptId: null };
    const clientSessionId = facebookSessionSteps(consent?.exchangeSteps).token_exchange?.clientSessionId;
    return { hasIncomplete: !!consent && !consent.completedAt, attemptId: consent?.id ?? null, ...(clientSessionId ? { clientSessionId } : {}) };
  }

  @Post('phone-numbers')
  @HttpCode(HttpStatus.OK)
  async addPhoneNumber(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: FacebookConnectAddPhoneDto,
  ): Promise<{ id: string }> {
    const consent = await this.getConsent(businessId, dto.attemptId);
    const accessToken = this.encryption.decrypt(consent.tokenEnc!);
    await this.authorizeWaba(businessId, dto.wabaId, accessToken, isEmbeddedSignupConsent(consent.exchangeSteps));
    return this.meta.addPhoneNumber(dto.wabaId, {
      countryCode: dto.countryCode, phoneNumber: dto.phoneNumber, displayName: dto.displayName.trim(),
    }, accessToken);
  }

  @Post('request-code')
  @HttpCode(HttpStatus.OK)
  async requestCode(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: FacebookConnectRequestCodeDto,
  ): Promise<{ success: boolean }> {
    const { accessToken } = await this.authorizePhone(businessId, dto);
    return this.meta.requestPhoneNumberCode(dto.phoneNumberId, dto.codeMethod, accessToken);
  }

  @Post('verify-code')
  @HttpCode(HttpStatus.OK)
  async verifyCode(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: FacebookConnectVerifyCodeDto,
  ): Promise<{ success: boolean }> {
    const { accessToken } = await this.authorizePhone(businessId, dto);
    return this.meta.verifyPhoneNumberCode(dto.phoneNumberId, dto.code, accessToken);
  }

  private async getConsent(businessId: string, attemptId?: string) {
    const latest = await this.prisma.onboardingAttempt.findFirst({
      where: { businessId, esVersion: 'flb', tokenEnc: { not: null } },
      orderBy: { createdAt: 'desc' },
    });
    if (!latest || !latest.tokenEnc) throw new NotFoundException('No Facebook Connect authorization found. Please reconnect with Facebook.');
    if (attemptId && latest.id !== attemptId) {
      const requested = await this.prisma.onboardingAttempt.findFirst({ where: { id: attemptId, businessId, esVersion: 'flb' } });
      if (!requested) throw new NotFoundException('Facebook Connect authorization not found.');
      throw new ConflictException('This Facebook authorization has been replaced. Please refresh the number list.');
    }
    if (latest.lastError?.startsWith('Superseded by ')) {
      throw new ConflictException('This Facebook authorization has been replaced. Please reconnect with Facebook.');
    }
    return latest;
  }

  private async authorizeWaba(businessId: string, wabaId: string, accessToken: string, embeddedSignup = false): Promise<void> {
    const wabas = embeddedSignup ? await this.meta.getEmbeddedSignupWhatsappAccounts(accessToken) : await this.meta.getSharedWhatsappAccounts(accessToken);
    if (!wabas.some((waba) => waba.wabaId === wabaId)) {
      throw new BadRequestException('This WhatsApp account is not available in the selected Facebook authorization.');
    }
    const existing = await this.prisma.whatsappAccount.findUnique({ where: { wabaId }, select: { businessId: true } });
    if (existing && existing.businessId !== businessId) throw new ConflictException('This WhatsApp account is already connected to another business.');
    const legacyOwner = await this.prisma.business.findFirst({
      where: { whatsappWabaId: wabaId, id: { not: businessId } }, select: { id: true },
    });
    if (legacyOwner) throw new ConflictException('This WhatsApp account is already connected to another business.');
  }

  private async authorizePhone(businessId: string, dto: FacebookConnectPhoneDto) {
    const consent = await this.getConsent(businessId, dto.attemptId);
    const accessToken = this.encryption.decrypt(consent.tokenEnc!);
    await this.authorizeWaba(businessId, dto.wabaId, accessToken, isEmbeddedSignupConsent(consent.exchangeSteps));
    const phones = await this.meta.getPhoneNumbersForWaba(dto.wabaId, accessToken);
    if (!phones.some((phone) => phone.id === dto.phoneNumberId)) {
      throw new BadRequestException('This phone number does not belong to the selected WhatsApp account. Please refresh the list.');
    }
    const existing = await this.prisma.phoneNumber.findUnique({
      where: { phoneNumberId: dto.phoneNumberId }, select: { whatsappAccount: { select: { businessId: true } } },
    });
    if (existing && existing.whatsappAccount.businessId !== businessId) throw new ConflictException('This number is already connected to another business.');
    const legacyOwner = await this.prisma.business.findUnique({
      where: { whatsappPhoneNumberId: dto.phoneNumberId }, select: { id: true },
    });
    if (legacyOwner && legacyOwner.id !== businessId) throw new ConflictException('This number is already connected to another business.');
    return { consent, accessToken };
  }

  private tokenExchangeStep(value: unknown): { status: string; at: string } {
    const steps = value as { token_exchange?: { status: string; at: string } } | null;
    return steps?.token_exchange ?? { status: 'done', at: new Date().toISOString() };
  }

  private async saveConsent(businessId: string, accessToken: string, clientSessionId?: string) {
    const tokenEnc = this.encryption.encrypt(accessToken);
    return this.prisma.$transaction(async tx => {
      const attempt = await tx.onboardingAttempt.create({
        data: {
          businessId, esVersion: 'flb', tokenEnc,
          exchangeSteps: { token_exchange: {
            status: 'done', at: new Date().toISOString(),
            ...(clientSessionId ? { source: 'embedded_signup_v4', clientSessionId } : {}),
          } },
        },
      });
      await tx.onboardingAttempt.updateMany({
        where: { businessId, completedAt: null, id: { not: attempt.id } },
        data: { completedAt: new Date(), lastError: 'Superseded by a newer Facebook Connect authorization.' },
      });
      return attempt;
    });
  }

  private async discoverAssets(accessToken: string, embeddedSignup = false): Promise<SharedAsset[]> {
    const wabas = embeddedSignup ? await this.meta.getEmbeddedSignupWhatsappAccounts(accessToken) : await this.meta.getSharedWhatsappAccounts(accessToken);
    const assets: SharedAsset[] = [];
    for (const waba of wabas) {
      const phones = await this.meta.getPhoneNumbersForWaba(waba.wabaId, accessToken);
      assets.push({
        wabaId: waba.wabaId, wabaName: waba.wabaName,
        businessPortfolioId: waba.businessPortfolioId, businessPortfolioName: waba.businessPortfolioName,
        phoneNumbers: phones.map((phone) => ({
          id: phone.id, displayPhoneNumber: phone.display_phone_number ?? null,
          verificationStatus: phone.code_verification_status, status: phone.status,
          platformType: phone.platform_type, isOnBizApp: phone.is_on_biz_app,
        })),
      });
    }
    return assets;
  }
}
