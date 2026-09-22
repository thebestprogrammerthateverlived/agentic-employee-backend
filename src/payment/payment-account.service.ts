import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { compare } from 'bcryptjs';

import { EnvConfig } from '../common/config/env.config';
import { OnboardingStateMachineService } from '../common/services/onboarding-state-machine.service';
import { PrismaService } from '../common/services/prisma.service';
import type { CreateSubaccountDto } from './dto/create-subaccount.dto';
import type { ResolveAccountDto } from './dto/resolve-account.dto';
import type { UpdateSubaccountDto } from './dto/update-subaccount.dto';
import {
  PAYMENT_PROVIDER,
  PaymentProvider,
} from './interfaces/payment-provider.interface';

// Countries whose setup fee is billed in Naira. Everyone else → USD.
const AFRICA_NGN_REGION = new Set([
  'NG', 'GH', 'KE', 'ZA', 'UG', 'TZ', 'RW', 'CI', 'SN', 'CM', 'ET', 'ZM', 'ZW',
]);

type SetupFee = { amount: number; currency: 'NGN' | 'USD'; waived: boolean };

/**
 * Dashboard-facing payment account management: the seller's Flutterwave
 * subaccount (where their 95% settles) and the one-time setup-fee activation
 * gate. Order/checkout payments live in PaymentService.
 */
@Injectable()
export class PaymentAccountService {
  private readonly logger = new Logger(PaymentAccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    private readonly stateMachine: OnboardingStateMachineService,
  ) {}

  private async setupFeeFor(country?: string | null): Promise<SetupFee> {
    const waived = await this.isSetupFeeWaived();
    const isNgn = country ? AFRICA_NGN_REGION.has(country.toUpperCase()) : true;
    return isNgn
      ? {
          amount: this.config.get('SETUP_FEE_NGN', { infer: true }),
          currency: 'NGN',
          waived,
        }
      : {
          amount: this.config.get('SETUP_FEE_USD', { infer: true }),
          currency: 'USD',
          waived,
        };
  }

  /**
   * Launch-promo gate for the setup fee. It's waived when SETUP_FEE_WAIVED=true
   * (global override), OR while the number of already-activated businesses is
   * still under SETUP_FEE_FREE_QUOTA (default 10). Once the quota is reached the
   * ₦25k wall returns automatically for every new signup — no redeploy needed.
   * "Activated" = `setupFeePaidAt` is set, which `activate()` stamps for BOTH
   * waived and paid activations, so each onboarded business counts exactly once.
   */
  private async isSetupFeeWaived(): Promise<boolean> {
    if (this.config.get('SETUP_FEE_WAIVED', { infer: true })) return true;
    const quota = this.config.get('SETUP_FEE_FREE_QUOTA', { infer: true }) ?? 0;
    if (quota <= 0) return false;
    const activatedCount = await this.prisma.business.count({
      where: { setupFeePaidAt: { not: null } },
    });
    return activatedCount < quota;
  }

  async getStatus(businessId: string) {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        flutterwaveSubaccountId: true,
        bankName: true,
        bankAccountLast4: true,
        country: true,
        isLive: true,
        setupFeePaidAt: true,
      },
    });
    return {
      hasSubaccount: !!biz.flutterwaveSubaccountId,
      bankName: biz.bankName,
      accountNumberMasked: biz.bankAccountLast4
        ? `••••••${biz.bankAccountLast4}`
        : null,
      country: biz.country ?? 'NG',
      isLive: biz.isLive,
      setupFeePaid: !!biz.setupFeePaidAt,
      setupFee: await this.setupFeeFor(biz.country),
    };
  }

  async getBanks(country = 'NG') {
    return { banks: await this.provider.listBanks(country) };
  }

  async createSubaccount(businessId: string, dto: CreateSubaccountDto) {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        businessName: true,
        ownerEmail: true,
        ownerPhone: true,
        country: true,
        revenueSharePercent: true,
      },
    });
    const country = (biz.country ?? 'NG').toUpperCase();

    const { subaccountId, numericId } = await this.provider.createSubaccount({
      accountBank: dto.bankCode,
      accountNumber: dto.accountNumber,
      businessName: biz.businessName,
      businessMobile: dto.businessMobile ?? biz.ownerPhone,
      businessEmail: biz.ownerEmail,
      country,
      splitType: 'percentage',
      splitValue: biz.revenueSharePercent / 100,
    });

    const bankName =
      (await this.provider.listBanks(country).catch(() => [])).find(
        (b) => b.code === dto.bankCode,
      )?.name ?? null;

    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        flutterwaveSubaccountId: subaccountId,
        // Persist the numeric id (was previously dropped) so a later
        // "change payout account" doesn't need to re-derive it.
        flutterwaveSubaccountNumericId: numericId,
        bankName,
        bankAccountLast4: dto.accountNumber.slice(-4),
      },
    });

    this.logger.log(
      `Subaccount ${subaccountId} created for business ${businessId}`,
    );
    return { subaccountId };
  }

  /**
   * Name-enquiry for the payout-account picker: resolve the account holder's
   * name so the seller can confirm the account is theirs before saving. Does
   * not mutate anything. NG banks only (Flutterwave constraint).
   */
  async resolveAccount(businessId: string, dto: ResolveAccountDto) {
    // businessId is unused for the lookup itself but kept on the signature so
    // the route stays tenant-scoped and future per-tenant policy is trivial.
    void businessId;
    const { accountName } = await this.provider.resolveAccount(
      dto.accountNumber,
      dto.bankCode,
    );
    return { accountName };
  }

  /**
   * Change the seller's payout (settlement) account on their existing
   * Flutterwave subaccount.
   *
   * Security: this moves where the seller's money settles, so it is gated on a
   * fresh password check (bcrypt against the stored hash) — a valid JWT alone
   * is not enough. Mismatch → 401.
   *
   * The numeric subaccount id is the PUT path param. Subaccounts created before
   * we persisted it (`flutterwaveSubaccountNumericId`) are backfilled lazily
   * via GET /v3/subaccounts/{subaccount_id}.
   */
  async updateSubaccount(businessId: string, dto: UpdateSubaccountDto) {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        businessName: true,
        ownerEmail: true,
        ownerPhone: true,
        country: true,
        passwordHash: true,
        revenueSharePercent: true,
        flutterwaveSubaccountId: true,
        flutterwaveSubaccountNumericId: true,
      },
    });

    // Re-auth: same bcrypt lib + compare() pattern as AuthService.login.
    const passwordOk = await compare(dto.password, biz.passwordHash);
    if (!passwordOk) {
      throw new UnauthorizedException('Incorrect password');
    }

    if (!biz.flutterwaveSubaccountId) {
      throw new BadRequestException(
        'No payout account to change. Connect one first.',
      );
    }

    const country = (biz.country ?? 'NG').toUpperCase();

    // Backfill the numeric id for legacy subaccounts created before the column
    // existed: GET /v3/subaccounts/{subaccount_id} returns it as data.id.
    let numericId = biz.flutterwaveSubaccountNumericId;
    if (!numericId) {
      const derived = await this.provider.getSubaccountNumericId(
        biz.flutterwaveSubaccountId,
      );
      if (!derived) {
        throw new BadRequestException(
          'Could not resolve your payout account at the provider. Please try again.',
        );
      }
      numericId = derived;
    }

    const { numericId: updatedNumericId } = await this.provider.updateSubaccount(
      numericId,
      {
        accountBank: dto.bankCode,
        accountNumber: dto.accountNumber,
        businessName: biz.businessName,
        businessEmail: biz.ownerEmail,
        businessMobile: dto.businessMobile ?? biz.ownerPhone,
        splitType: 'percentage',
        splitValue: biz.revenueSharePercent / 100,
      },
    );

    const bankName =
      (await this.provider.listBanks(country).catch(() => [])).find(
        (b) => b.code === dto.bankCode,
      )?.name ?? null;

    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        flutterwaveSubaccountNumericId: updatedNumericId,
        bankName,
        bankAccountLast4: dto.accountNumber.slice(-4),
      },
    });

    this.logger.log(
      `Payout account changed for business ${businessId} (subaccount ${updatedNumericId})`,
    );
    return { updated: true as const };
  }

  /**
   * Starts the one-time setup-fee checkout, or activates immediately when the
   * fee is waived (launch promo) or already paid. The webhook flips the store
   * live on a real payment via markSetupFeePaidByTxRef().
   */
  async startSetupFeeCheckout(businessId: string) {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        country: true,
        isLive: true,
        setupFeePaidAt: true,
        ownerEmail: true,
        ownerName: true,
        ownerPhone: true,
      },
    });

    if (biz.isLive || biz.setupFeePaidAt) {
      return { activated: true as const };
    }

    const fee = await this.setupFeeFor(biz.country);
    if (fee.waived) {
      await this.activate(businessId);
      this.logger.log(`Setup fee waived → activated business ${businessId}`);
      return { activated: true as const };
    }

    const txRef = `setup-${businessId}-${Date.now()}`;
    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const redirectUrl =
      this.config.get('PAYMENT_REDIRECT_URL', { infer: true }) ??
      `${frontendUrl}/onboarding/activate`;

    const { checkoutUrl } = await this.provider.createPaymentLink({
      txRef,
      amount: fee.amount,
      currency: fee.currency,
      redirectUrl,
      customer: {
        email: biz.ownerEmail,
        name: biz.ownerName,
        phone: biz.ownerPhone,
      },
      title: 'Store Activation',
      description: 'One-time White-Glove Activation',
      meta: { kind: 'setup_fee', businessId },
      // No split — the setup fee is 100% to the platform account.
    });

    await this.prisma.business.update({
      where: { id: businessId },
      data: { setupFeeTxRef: txRef },
    });

    return { checkoutUrl };
  }

  /**
   * Idempotently flips a business live once its setup fee is confirmed
   * (webhook). `flwTransactionId` is accepted for parity with the order path
   * but unused — setup fees don't create a Payment row (they're a one-off
   * activation gate). Logged for traceability.
   */
  async markSetupFeePaidByTxRef(
    txRef: string,
    flwTransactionId?: string | number,
  ): Promise<void> {
    const biz = await this.prisma.business.findUnique({
      where: { setupFeeTxRef: txRef },
      select: { id: true, setupFeePaidAt: true },
    });
    if (!biz) {
      this.logger.warn(`Setup-fee webhook: no business for txRef ${txRef}`);
      return;
    }
    if (biz.setupFeePaidAt) return; // already processed
    await this.activate(biz.id);
    this.logger.log(
      `Setup fee paid → activated business ${biz.id} (flwTxId=${flwTransactionId ?? 'n/a'})`,
    );
  }

  private async activate(businessId: string): Promise<void> {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: { onboardingStatus: true, isLive: true },
    });

    if (biz.isLive) return;

    if (biz.onboardingStatus === 'WA_CONNECTED') {
      // Normal path: WhatsApp connected, now activate.
      await this.stateMachine.transition(businessId, 'LIVE');
      await this.prisma.business.update({
        where: { id: businessId },
        data: { isLive: true, setupFeePaidAt: new Date() },
      });
    } else {
      // 7.4: Setup fee arrived before WhatsApp connection. Record the payment
      // but defer activation — the ES persist step will auto-promote to LIVE
      // when it sees setupFeePaidAt is already set.
      await this.prisma.business.update({
        where: { id: businessId },
        data: { setupFeePaidAt: new Date() },
      });
      this.logger.warn(
        `Setup fee paid but business ${businessId} is at ${biz.onboardingStatus}, not WA_CONNECTED. Activation deferred until WhatsApp connects.`,
      );
    }
  }
}
