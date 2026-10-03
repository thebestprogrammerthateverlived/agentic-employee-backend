import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../../common/config/env.config';
import { PrismaService } from '../../common/services/prisma.service';
import { EncryptionService } from '../../common/services/encryption.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationType } from '../../notifications/dto/notification-type.enum';
import { PAYMENT_PROVIDER } from '../../payment/interfaces/payment-provider.interface';
import { LedgerService } from './ledger.service';

/**
 * Card tokenization and charging for hybrid billing.
 * Stores encrypted card tokens, initiates small auth charges to capture cards,
 * and charges cards when proceeds don't cover service fees.
 */
@Injectable()
export class CardService {
  private readonly logger = new Logger(CardService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly config: ConfigService<EnvConfig, true>,
    @Inject(PAYMENT_PROVIDER) private readonly provider: any,
    private readonly ledger: LedgerService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Initiate card capture flow. Returns Flutterwave inline checkout config
   * for a small ₦50 auth charge. The frontend will use FlutterwaveCheckout.
   */
  async initiateCardCapture(businessId: string, consentGrantedAt: Date): Promise<{ checkoutConfig: any }> {
    // Verify business exists and BVN verified
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { bvnVerified: true, ownerEmail: true, businessName: true },
    });

    if (!business) {
      throw new NotFoundException('Business not found');
    }

    if (!business.bvnVerified) {
      throw new ForbiddenException(
        'BVN verification is required before adding a card. Please verify your identity first.',
      );
    }

    // Store consent timestamp
    await this.prisma.business.update({
      where: { id: businessId },
      data: { cardConsentGrantedAt: consentGrantedAt },
    });

    // Create a small auth charge to capture the card token
    const txRef = `card-setup-${businessId}-${Date.now()}`;
    const authAmountNgn = 50; // Small auth charge

    const checkoutUrl = await this.provider.createPaymentLink({
      txRef,
      amount: authAmountNgn,
      currency: 'NGN',
      redirectUrl: `${this.config.get('FRONTEND_URL')}/settings/billing/card-captured`,
      customer: {
        email: business.ownerEmail,
        name: business.businessName,
        phone: '',
      },
      title: 'Card Verification',
      description: 'Small authorization charge to verify your card (will be refunded)',
      meta: { businessId, purpose: 'card-capture' },
    });

    this.logger.log(`Card capture initiated for business=${businessId}, txRef=${txRef}`);

    return {
      checkoutConfig: {
        checkoutUrl: checkoutUrl.checkoutUrl,
        txRef,
        amount: authAmountNgn,
      },
    };
  }

  /**
   * Handle successful card capture. Extracts token from the verified transaction,
   * encrypts and stores it, then refunds the auth charge.
   */
  async handleCardCaptured(businessId: string, flwTransactionId: string): Promise<void> {
    // Verify the transaction
    const verified = await this.provider.verifyTransaction(flwTransactionId);

    if (verified.status !== 'successful') {
      throw new BadRequestException(`Transaction verification failed: ${verified.status}`);
    }

    // Extract card token from response
    const card = (verified.raw as any)?.data?.card;
    if (!card?.token) {
      throw new BadRequestException('Card token not found in transaction response');
    }

    // Encrypt token
    const cardTokenEnc = this.encryption.encrypt(card.token);

    // Store card details
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        cardTokenEnc,
        cardLast4: card.last_4digits || card.last4 || '',
        cardBrand: card.type || card.brand || '',
        cardExpiryMonth: card.expiry_month ? parseInt(card.expiry_month, 10) : null,
        cardExpiryYear: card.expiry_year ? parseInt(card.expiry_year, 10) : null,
        cardFailCount: 0,
        cardLastFailedAt: null,
      },
    });

    // Refund the auth charge
    try {
      await this.provider.refundTransaction(flwTransactionId);
      this.logger.log(`Refunded card auth charge: FLW transaction ${flwTransactionId}`);
    } catch (err) {
      this.logger.warn(
        `Failed to refund card auth charge ${flwTransactionId}: ${(err as Error).message}`,
      );
    }

    this.logger.log(`Card captured and stored for business=${businessId}`);

    this.notifications
      .send(businessId, NotificationType.CARD_ADDED, null, {} as never)
      .catch((err: Error) =>
        this.logger.warn(`Failed to send CARD_ADDED: ${err.message}`),
      );
  }

  /**
   * Charge a tokenized card for service fees.
   * Returns success/failure and decline type (hard vs soft).
   */
  async chargeCard(
    businessId: string,
    amountNgn: number,
    description: string,
  ): Promise<{
    success: boolean;
    declineType?: 'hard' | 'soft';
    flwResponseCode?: string;
  }> {
    // Load business card details
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        cardTokenEnc: true,
        ownerEmail: true,
        cardFailCount: true,
      },
    });

    if (!business?.cardTokenEnc) {
      throw new BadRequestException('No card on file');
    }

    // Decrypt token
    const token = this.encryption.decrypt(business.cardTokenEnc);

    // Attempt charge
    const txRef = `card-charge-${businessId}-${Date.now()}`;
    try {
      const result = await this.provider.chargeTokenizedCard({
        token,
        email: business.ownerEmail,
        amount: amountNgn,
        currency: 'NGN',
        txRef,
        narration: description,
      });

      if (result.status === 'successful') {
        // Success: record credit in ledger, reset fail count
        await this.ledger.recordCardTopUp(businessId, amountNgn, txRef);

        await this.prisma.business.update({
          where: { id: businessId },
          data: {
            cardFailCount: 0,
            cardLastFailedAt: null,
          },
        });

        this.logger.log(
          `Card charged successfully: business=${businessId}, amount=${amountNgn}, txRef=${txRef}`,
        );

        return { success: true };
      } else {
        // Failed charge — increment fail count
        await this.prisma.business.update({
          where: { id: businessId },
          data: {
            cardFailCount: (business.cardFailCount ?? 0) + 1,
            cardLastFailedAt: new Date(),
          },
        });

        // Detect hard vs soft decline (simplified — in production, parse response codes)
        const declineType: 'hard' | 'soft' = result.status.includes('card_expired') ||
          result.status.includes('insufficient_funds')
          ? 'soft'
          : 'hard';

        this.logger.warn(
          `Card charge failed: business=${businessId}, status=${result.status}, decline=${declineType}`,
        );

        this.notifications
          .send(businessId, NotificationType.CARD_CHARGE_FAILED, null, {
            amountNgn,
            reason: result.status,
          } as never)
          .catch((err: Error) =>
            this.logger.warn(`Failed to send CARD_CHARGE_FAILED: ${err.message}`),
          );

        return {
          success: false,
          declineType,
          flwResponseCode: result.status,
        };
      }
    } catch (err) {
      this.logger.error(
        `Card charge error: business=${businessId}, error=${(err as Error).message}`,
      );

      await this.prisma.business.update({
        where: { id: businessId },
        data: {
          cardFailCount: (business.cardFailCount ?? 0) + 1,
          cardLastFailedAt: new Date(),
        },
      });

      return {
        success: false,
        declineType: 'hard',
        flwResponseCode: 'EXCEPTION',
      };
    }
  }

  /**
   * Remove card from business account.
   */
  async removeCard(businessId: string): Promise<void> {
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        cardTokenEnc: null,
        cardLast4: null,
        cardBrand: null,
        cardExpiryMonth: null,
        cardExpiryYear: null,
        cardFailCount: 0,
        cardLastFailedAt: null,
        cardConsentGrantedAt: null,
      },
    });

    this.logger.log(`Card removed for business=${businessId}`);
  }

  /**
   * Get card status (without token).
   */
  async getCardStatus(businessId: string): Promise<{
    hasCard: boolean;
    last4?: string;
    brand?: string;
    expiryMonth?: number;
    expiryYear?: number;
    consentGrantedAt?: Date;
    failCount: number;
  }> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        cardTokenEnc: true,
        cardLast4: true,
        cardBrand: true,
        cardExpiryMonth: true,
        cardExpiryYear: true,
        cardConsentGrantedAt: true,
        cardFailCount: true,
      },
    });

    if (!business) {
      throw new NotFoundException('Business not found');
    }

    return {
      hasCard: !!business.cardTokenEnc,
      last4: business.cardLast4 ?? undefined,
      brand: business.cardBrand ?? undefined,
      expiryMonth: business.cardExpiryMonth ?? undefined,
      expiryYear: business.cardExpiryYear ?? undefined,
      consentGrantedAt: business.cardConsentGrantedAt ?? undefined,
      failCount: business.cardFailCount ?? 0,
    };
  }
}
