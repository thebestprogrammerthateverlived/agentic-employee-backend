import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../common/services/prisma.service';
import { watMonthBounds } from '../utils/wat-month';

interface RecordUsageParams {
  businessId: string;
  serviceKey: string;
  quantity?: number;
  phoneNumberId?: string;
  metadata?: Record<string, unknown>;
  dedupKey?: string;
  totalChargeNgnOverride?: number;
}

export interface UsageSummaryItem {
  key: string;
  usageCount: number;
  costNgn: number;
}

/**
 * Records service usage and creates corresponding ledger entries.
 * Metering must never break the main flow — errors are logged, not thrown.
 */
@Injectable()
export class MeteringService {
  private readonly logger = new Logger(MeteringService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Record a single usage event and debit the business's ledger.
   * Idempotent on dedupKey — silently returns if the key already exists.
   */
  async recordUsage(params: RecordUsageParams): Promise<void> {
    const {
      businessId,
      serviceKey,
      quantity = 1,
      phoneNumberId,
      metadata,
      dedupKey,
      totalChargeNgnOverride,
    } = params;

    try {
      // Skip metering if services are paused (dunning) — don't charge for
      // degraded mode or usage while suspended.
      const biz = await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { servicesPausedAt: true },
      });
      if (biz?.servicesPausedAt) {
        this.logger.debug(
          `[metering] Skipping metering for ${businessId} — services paused`,
        );
        return;
      }

      await this.prisma.$transaction(async (tx) => {
        // Cast: billing models added by migration; generated client doesn't
        // have them until `prisma generate` runs.
        const txAny = tx as any;

        // 1. Dedup check — if the key already exists, abort silently.
        if (dedupKey) {
          const existing = await txAny.serviceUsageEvent.findUnique({
            where: { dedupKey },
          });
          if (existing) {
            this.logger.debug(
              `[metering] Dedup hit for key=${dedupKey}, skipping`,
            );
            return;
          }
        }

        // 2. Resolve the unit price: prefer the business's snapshot, fall back
        //    to the Service table's default.
        let unitPriceNgn = 0;

        const businessService = await txAny.businessService.findFirst({
          where: {
            businessId,
            serviceKey,
            disabledAt: null,
            ...(phoneNumberId ? { phoneNumberId } : {}),
          },
        });

        if (businessService) {
          unitPriceNgn = businessService.priceSnapshotNgn;
        } else {
          const service = await txAny.service.findUnique({
            where: { key: serviceKey },
          });
          unitPriceNgn = service?.unitPriceNgn ?? 0;
        }

        // 3. Create the usage event.
        const event = await txAny.serviceUsageEvent.create({
          data: {
            businessId,
            phoneNumberId: phoneNumberId ?? null,
            serviceKey,
            quantity,
            unitPriceNgnSnapshot: unitPriceNgn,
            metadata: metadata as object | undefined,
            dedupKey: dedupKey ?? null,
          },
        });

        // 4. Debit the ledger. For tiered/complex pricing (e.g. SALES_INSIGHTS
        //    base + extra blocks), the caller passes totalChargeNgnOverride
        //    because the cost isn't simply unitPrice * quantity.
        const totalCharge = totalChargeNgnOverride ?? unitPriceNgn * quantity;
        if (totalCharge > 0) {
          await txAny.ledgerEntry.create({
            data: {
              businessId,
              type: 'SERVICE_CHARGE_DEBIT',
              amountNgn: -totalCharge,
              description: `Service charge: ${serviceKey} x${quantity}`,
              referenceId: event.id,
              referenceType: 'ServiceUsageEvent',
            },
          });
        }
      });
    } catch (err) {
      // Metering failures must never break the main flow.
      this.logger.warn(
        `[metering] Failed to record usage for business=${params.businessId} service=${params.serviceKey}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Count usage events for the current WAT calendar month.
   */
  async getUsageThisMonth(
    businessId: string,
    serviceKey?: string,
  ): Promise<number> {
    const { start, end } = watMonthBounds();
    return (this.prisma as any).serviceUsageEvent.count({
      where: {
        businessId,
        ...(serviceKey ? { serviceKey } : {}),
        occurredAt: { gte: start, lt: end },
      },
    });
  }

  /**
   * Per-service usage summary for a given month (defaults to current WAT month).
   * Cost is derived from the ledger (SERVICE_CHARGE_DEBIT entries), not from
   * summing usage-event unit prices, because tiered services (SALES_INSIGHTS)
   * have a total that isn't simply unitPrice × quantity.
   */
  async getUsageSummary(
    businessId: string,
    year?: number,
    month?: number,
  ): Promise<UsageSummaryItem[]> {
    const { start, end } =
      year != null && month != null
        ? this.monthBounds(year, month)
        : watMonthBounds();

    // Usage counts from ServiceUsageEvent
    const usageGroups: { serviceKey: string; _count: number }[] =
      await (this.prisma as any).serviceUsageEvent.groupBy({
        by: ['serviceKey'],
        where: {
          businessId,
          occurredAt: { gte: start, lt: end },
        },
        _count: true,
      });

    // Costs from LedgerEntry (the ledger has the correct total including
    // tiered pricing overrides). SERVICE_CHARGE_DEBIT amounts are negative,
    // so we negate to get positive cost figures.
    const ledgerEntries: { referenceId: string; amountNgn: number }[] =
      await (this.prisma as any).ledgerEntry.findMany({
        where: {
          businessId,
          type: 'SERVICE_CHARGE_DEBIT',
          createdAt: { gte: start, lt: end },
        },
        select: { referenceId: true, amountNgn: true },
      });

    // Map usage event IDs to their service keys for ledger→service resolution
    const eventIds = ledgerEntries
      .map((e: any) => e.referenceId)
      .filter(Boolean);
    const events: { id: string; serviceKey: string }[] =
      eventIds.length > 0
        ? await (this.prisma as any).serviceUsageEvent.findMany({
            where: { id: { in: eventIds } },
            select: { id: true, serviceKey: true },
          })
        : [];
    const eventKeyMap = new Map(events.map((e) => [e.id, e.serviceKey]));

    // Sum ledger costs per service
    const costByService: Record<string, number> = {};
    for (const entry of ledgerEntries) {
      const key = eventKeyMap.get(entry.referenceId ?? '') ?? 'UNKNOWN';
      costByService[key] = (costByService[key] ?? 0) + Math.abs(entry.amountNgn);
    }

    // Merge usage counts and ledger costs
    const allKeys = new Set([
      ...usageGroups.map((g) => g.serviceKey),
      ...Object.keys(costByService),
    ]);

    const usageMap = new Map(usageGroups.map((g) => [g.serviceKey, g._count]));
    return Array.from(allKeys).map((key) => ({
      key,
      usageCount: usageMap.get(key) ?? 0,
      costNgn: costByService[key] ?? 0,
    }));
  }

  // ---- internal ----

  private monthBounds(year: number, month: number) {
    // WAT offset: 1 hour
    const WAT_OFFSET_MS = 60 * 60 * 1000;
    const start = new Date(Date.UTC(year, month - 1, 1) - WAT_OFFSET_MS);
    const end = new Date(Date.UTC(year, month, 1) - WAT_OFFSET_MS);
    return { start, end };
  }
}
