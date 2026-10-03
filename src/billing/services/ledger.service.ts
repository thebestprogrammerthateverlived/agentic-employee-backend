import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../common/services/prisma.service';

/**
 * Append-only financial ledger. Every money movement — sales, fees, service
 * charges, withdrawals, manual adjustments — is recorded here. No update or
 * delete methods exist by design.
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Record a completed sale. Creates TWO entries atomically:
   *  - SALE_CREDIT  (positive — gross amount the customer paid)
   *  - FLW_FEE_DEBIT (negative — Flutterwave's processing fee estimate)
   */
  async creditSale(
    businessId: string,
    orderId: string,
    grossAmountNgn: number,
    flwFeeEstimateNgn: number,
  ) {
    this.logger.log(
      `Recording sale credit for business=${businessId} order=${orderId}: gross=${grossAmountNgn}, flwFee=${flwFeeEstimateNgn}`,
    );
    // Cast: ledgerEntry model added by the billing migration.
    const ledger = this.prisma as any;
    return this.prisma.$transaction([
      ledger.ledgerEntry.create({
        data: {
          businessId,
          type: 'SALE_CREDIT',
          amountNgn: grossAmountNgn,
          description: `Sale credit for order ${orderId}`,
          referenceId: orderId,
          referenceType: 'Order',
        },
      }),
      ledger.ledgerEntry.create({
        data: {
          businessId,
          type: 'FLW_FEE_DEBIT',
          amountNgn: -flwFeeEstimateNgn,
          description: `Flutterwave fee for order ${orderId}`,
          referenceId: orderId,
          referenceType: 'Order',
        },
      }),
    ]);
  }

  /**
   * Debit a service charge (e.g. per-conversation AI fee).
   */
  async debitServiceCharge(
    businessId: string,
    serviceKey: string,
    amountNgn: number,
    usageEventId: string,
  ) {
    return (this.prisma as any).ledgerEntry.create({
      data: {
        businessId,
        type: 'SERVICE_CHARGE_DEBIT',
        amountNgn: -amountNgn,
        description: `Service charge: ${serviceKey}`,
        referenceId: usageEventId,
        referenceType: 'ServiceUsageEvent',
      },
    });
  }

  /**
   * Debit a withdrawal (money leaving the platform to the seller's bank).
   */
  async debitWithdrawal(
    businessId: string,
    withdrawalId: string,
    amountNgn: number,
    feesNgn: number,
  ) {
    return (this.prisma as any).ledgerEntry.create({
      data: {
        businessId,
        type: 'WITHDRAWAL_DEBIT',
        amountNgn: -(amountNgn + feesNgn),
        description: `Withdrawal ${withdrawalId} (amount: ${amountNgn}, fees: ${feesNgn})`,
        referenceId: withdrawalId,
        referenceType: 'WithdrawalRequest',
      },
    });
  }

  /**
   * Manual credit adjustment (e.g. goodwill, error correction).
   */
  async creditAdjustment(
    businessId: string,
    amountNgn: number,
    description: string,
    referenceId?: string,
  ) {
    return (this.prisma as any).ledgerEntry.create({
      data: {
        businessId,
        type: 'ADJUSTMENT_CREDIT',
        amountNgn,
        description,
        referenceId: referenceId ?? null,
        referenceType: referenceId ? 'Adjustment' : null,
      },
    });
  }

  /**
   * Record a card top-up (hybrid billing — card charged to cover deficit).
   */
  async recordCardTopUp(
    businessId: string,
    amountNgn: number,
    txRef: string,
  ) {
    this.logger.log(
      `Recording card top-up for business=${businessId}: ${amountNgn} NGN, txRef=${txRef}`,
    );
    return (this.prisma as any).ledgerEntry.create({
      data: {
        businessId,
        type: 'CARD_TOPUP_CREDIT',
        amountNgn,
        description: `Card top-up via ${txRef}`,
        referenceId: txRef,
        referenceType: 'CardCharge',
      },
    });
  }

  /**
   * Retrieve ledger entries for a business, newest first.
   */
  async getEntries(businessId: string, from?: Date, to?: Date) {
    return (this.prisma as any).ledgerEntry.findMany({
      where: {
        businessId,
        ...(from || to
          ? {
              createdAt: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lt: to } : {}),
              },
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
  }
}
