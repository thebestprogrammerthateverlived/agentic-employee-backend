import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../common/services/prisma.service';

export interface BalanceSummary {
  grossSales: number;
  flwFees: number;
  serviceCharges: number;
  withdrawals: number;
  adjustments: number;
  netAvailable: number;
}

// Ledger entry type strings matching the Prisma LedgerEntryType enum. Using
// string literals avoids importing the generated enum that doesn't exist until
// the billing migration is applied and `prisma generate` is re-run.
const SALE_CREDIT = 'SALE_CREDIT';
const FLW_FEE_DEBIT = 'FLW_FEE_DEBIT';
const SERVICE_CHARGE_DEBIT = 'SERVICE_CHARGE_DEBIT';
const WITHDRAWAL_DEBIT = 'WITHDRAWAL_DEBIT';
const ADJUSTMENT_CREDIT = 'ADJUSTMENT_CREDIT';

/**
 * Derives balance from ledger entries — never stores a balance value.
 * Every number is in NGN whole units (kobo precision not needed for MVP).
 */
@Injectable()
export class BalanceService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * All-time balance for a business, derived by summing ledger entries per type.
   */
  async getBalance(businessId: string): Promise<BalanceSummary> {
    // Cast: the ledgerEntry model is added by the billing migration; the
    // generated client won't expose it until `prisma generate` runs.
    const groups = await (this.prisma as any).ledgerEntry.groupBy({
      by: ['type'],
      where: { businessId },
      _sum: { amountNgn: true },
    });

    const sums: Record<string, number> = {};
    for (const g of groups as { type: string; _sum: { amountNgn: number | null } }[]) {
      sums[g.type] = g._sum.amountNgn ?? 0;
    }

    const grossSales = sums[SALE_CREDIT] ?? 0;
    const flwFees = sums[FLW_FEE_DEBIT] ?? 0;
    const serviceCharges = sums[SERVICE_CHARGE_DEBIT] ?? 0;
    const withdrawals = sums[WITHDRAWAL_DEBIT] ?? 0;
    const adjustments = sums[ADJUSTMENT_CREDIT] ?? 0;

    return {
      grossSales,
      flwFees,
      serviceCharges,
      withdrawals,
      adjustments,
      netAvailable: grossSales + flwFees + serviceCharges + withdrawals + adjustments,
    };
  }

  /**
   * Date-filtered balance breakdown, plus the detailed ServiceUsageEvent log
   * for the period (so the dashboard can show per-service cost lines).
   */
  async getBalanceBreakdown(businessId: string, from?: Date, to?: Date) {
    const dateFilter =
      from || to
        ? {
            createdAt: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lt: to } : {}),
            },
          }
        : {};

    const groups = await (this.prisma as any).ledgerEntry.groupBy({
      by: ['type'],
      where: { businessId, ...dateFilter },
      _sum: { amountNgn: true },
    });

    const sums: Record<string, number> = {};
    for (const g of groups as { type: string; _sum: { amountNgn: number | null } }[]) {
      sums[g.type] = g._sum.amountNgn ?? 0;
    }

    const grossSales = sums[SALE_CREDIT] ?? 0;
    const flwFees = sums[FLW_FEE_DEBIT] ?? 0;
    const serviceCharges = sums[SERVICE_CHARGE_DEBIT] ?? 0;
    const withdrawals = sums[WITHDRAWAL_DEBIT] ?? 0;
    const adjustments = sums[ADJUSTMENT_CREDIT] ?? 0;

    const usageOccurredFilter =
      from || to
        ? {
            occurredAt: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lt: to } : {}),
            },
          }
        : {};

    const usageEvents = await (this.prisma as any).serviceUsageEvent.findMany({
      where: { businessId, ...usageOccurredFilter },
      orderBy: { occurredAt: 'desc' },
    });

    return {
      grossSales,
      flwFees,
      serviceCharges,
      withdrawals,
      adjustments,
      netAvailable: grossSales + flwFees + serviceCharges + withdrawals + adjustments,
      usageEvents,
    };
  }

  /**
   * Quick check: does this business owe the platform money?
   */
  async hasDeficit(businessId: string): Promise<boolean> {
    const balance = await this.getBalance(businessId);
    return balance.netAvailable < 0;
  }
}
