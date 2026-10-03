import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PrismaService } from '../../common/services/prisma.service';
import { EnvConfig } from '../../common/config/env.config';
import { MeteringService } from './metering.service';
import { ServiceSubscriptionService } from './service-subscription.service';
import { BalanceService } from './balance.service';
import { WithdrawalService } from './withdrawal.service';
import { HybridChargeService } from './hybrid-charge.service';
import { watMonthBounds } from '../utils/wat-month';

/**
 * Monthly billing scheduler for flat-fee services (INVENTORY_MANAGEMENT,
 * SALES_INSIGHTS, STAFF_SEAT, EXTRA_WHATSAPP_NUMBER). Runs daily and bills
 * on the 1st of each WAT month. Idempotent via dedupKey — safe to re-run.
 *
 * NOTE (single-instance assumption): uses setInterval, so it runs once per
 * process. The backend runs always-on as a single Lightsail instance today; if it
 * ever scales horizontally, move this to a BullMQ repeatable job so it doesn't
 * duplicate on every replica.
 */
@Injectable()
export class BillingSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingSchedulerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly intervalMs = 24 * 60 * 60 * 1000; // daily

  constructor(
    private readonly prisma: PrismaService,
    private readonly metering: MeteringService,
    private readonly subscriptions: ServiceSubscriptionService,
    private readonly balance: BalanceService,
    private readonly withdrawals: WithdrawalService,
    private readonly hybridCharge: HybridChargeService,
    private readonly config: ConfigService<EnvConfig>,
  ) {}

  onModuleInit(): void {
    // Start timer — first tick after 60s delay, then every 24h
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
    setTimeout(() => void this.tick(), 60_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return; // never overlap runs
    this.running = true;

    try {
      const now = new Date();
      const watTime = new Date(now.getTime() + 60 * 60 * 1000); // UTC+1
      const watDay = watTime.getUTCDate();

      // Daily auto-payout check — runs every day
      await this.checkAutoPayouts(now);

      // Monthly billing — runs on the 1st of the WAT month
      if (watDay !== 1) {
        this.logger.debug('Not the 1st of the WAT month, skipping billing run');
        return;
      }

      this.logger.log('Monthly billing run starting');

      // Get all businesses
      const businesses = await this.prisma.business.findMany({
        select: { id: true, businessName: true },
      });

      let billed = 0;
      let failed = 0;

      for (const business of businesses) {
        try {
          await this.billBusiness(business.id, now);
          billed++;
        } catch (err) {
          failed++;
          this.logger.warn(
            `billing failed for business=${business.id}: ${(err as Error).message}`,
          );
        }
      }

      this.logger.log(
        `Monthly billing run complete: ${billed} businesses billed, ${failed} failed`,
      );
    } catch (err) {
      this.logger.error(`billing scheduler tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async billBusiness(businessId: string, now: Date): Promise<void> {
    // Get enabled services for this business
    const enabledServices = await this.subscriptions.getEnabledServices(businessId);
    if (enabledServices.length === 0) return;

    const serviceKeys = enabledServices.map((s: any) => s.serviceKey);
    const watTime = new Date(now.getTime() + 60 * 60 * 1000); // UTC+1
    const year = watTime.getUTCFullYear();
    const month = watTime.getUTCMonth() + 1; // 1-12

    // Bill INVENTORY_MANAGEMENT
    if (serviceKeys.includes('INVENTORY_MANAGEMENT')) {
      await this.billInventoryManagement(businessId, year, month);
    }

    // Bill SALES_INSIGHTS
    if (serviceKeys.includes('SALES_INSIGHTS')) {
      await this.billSalesInsights(businessId, year, month, now);
    }

    // Bill STAFF_SEAT
    if (serviceKeys.includes('STAFF_SEAT')) {
      await this.billStaffSeats(businessId, year, month);
    }

    // Bill EXTRA_WHATSAPP_NUMBER
    if (serviceKeys.includes('EXTRA_WHATSAPP_NUMBER')) {
      await this.billExtraNumbers(businessId, year, month);
    }

    // Settle any negative balance via card (Phase 3)
    try {
      await this.hybridCharge.settleServiceCharges(businessId);
    } catch (err) {
      this.logger.warn(
        `hybrid charge failed for business=${businessId}: ${(err as Error).message}`,
      );
    }
  }

  private async billInventoryManagement(
    businessId: string,
    year: number,
    month: number,
  ): Promise<void> {
    // Count active products
    const productCount = await this.prisma.product.count({
      where: { businessId, isActive: true },
    });

    const freeAllowance = this.config.get('CATALOG_FREE_PRODUCTS', { infer: true }) ?? 30;
    const blockSize = this.config.get('CATALOG_BLOCK_SIZE', { infer: true }) ?? 50;
    const blockPriceNgn = this.config.get('CATALOG_BLOCK_PRICE_NGN', { infer: true }) ?? 500;

    const billableProducts = Math.max(0, productCount - freeAllowance);
    const blocks = Math.ceil(billableProducts / blockSize);
    const totalChargeNgn = blocks * blockPriceNgn;

    if (totalChargeNgn > 0) {
      const dedupKey = `monthly_INVENTORY_MANAGEMENT_${businessId}_${year}_${month}`;
      await this.metering.recordUsage({
        businessId,
        serviceKey: 'INVENTORY_MANAGEMENT',
        quantity: blocks,
        metadata: { productCount, freeAllowance, blockSize, blockPriceNgn },
        dedupKey,
      });

      this.logger.log(
        `Billed INVENTORY_MANAGEMENT for business=${businessId}: ${blocks} blocks (${productCount} products) = ₦${totalChargeNgn}`,
      );
    }
  }

  private async billSalesInsights(
    businessId: string,
    year: number,
    month: number,
    now: Date,
  ): Promise<void> {
    // Count orders created in the PREVIOUS WAT month
    const prevMonthDate = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000);
    const { start, end } = watMonthBounds(prevMonthDate);

    const orderCount = await this.prisma.order.count({
      where: {
        businessId,
        createdAt: {
          gte: start,
          lt: end,
        },
      },
    });

    const basePriceNgn =
      this.config.get('SALES_INSIGHTS_BASE_PRICE_NGN', { infer: true }) ?? 2000;
    const baseBlock = this.config.get('SALES_INSIGHTS_ORDER_BLOCK', { infer: true }) ?? 200;
    const blockPriceNgn =
      this.config.get('SALES_INSIGHTS_BLOCK_PRICE_NGN', { infer: true }) ?? 1000;

    const extraOrders = Math.max(0, orderCount - baseBlock);
    const extraBlocks = Math.ceil(extraOrders / baseBlock);
    const totalChargeNgn = basePriceNgn + extraBlocks * blockPriceNgn;

    const dedupKey = `monthly_SALES_INSIGHTS_${businessId}_${year}_${month}`;
    await this.metering.recordUsage({
      businessId,
      serviceKey: 'SALES_INSIGHTS',
      quantity: 1,
      totalChargeNgnOverride: totalChargeNgn,
      metadata: {
        orderCount,
        baseBlock,
        extraBlocks,
        basePriceNgn,
        blockPriceNgn,
        totalChargeNgn,
      },
      dedupKey,
    });

    this.logger.log(
      `Billed SALES_INSIGHTS for business=${businessId}: ${orderCount} orders (${extraBlocks} extra blocks) = ₦${totalChargeNgn}`,
    );
  }

  private async billStaffSeats(
    businessId: string,
    year: number,
    month: number,
  ): Promise<void> {
    // Count active staff members beyond the owner
    // NOTE: StaffMember model doesn't exist yet — for now, always 0 extra seats.
    // When staff roles are built, count: (StaffMember.count where businessId and active = true)
    const extraSeats = 0;

    if (extraSeats > 0) {
      const seatPriceNgn = this.config.get('STAFF_SEAT_PRICE_NGN', { infer: true }) ?? 1000;
      const totalChargeNgn = extraSeats * seatPriceNgn;

      const dedupKey = `monthly_STAFF_SEAT_${businessId}_${year}_${month}`;
      await this.metering.recordUsage({
        businessId,
        serviceKey: 'STAFF_SEAT',
        quantity: extraSeats,
        metadata: { extraSeats, seatPriceNgn },
        dedupKey,
      });

      this.logger.log(
        `Billed STAFF_SEAT for business=${businessId}: ${extraSeats} extra seats = ₦${totalChargeNgn}`,
      );
    }
  }

  private async billExtraNumbers(
    businessId: string,
    year: number,
    month: number,
  ): Promise<void> {
    // Count connected PhoneNumber rows for the business
    const phoneCount = await this.prisma.phoneNumber.count({
      where: {
        whatsappAccount: {
          businessId,
        },
      },
    });

    const freeNumbers = this.config.get('FREE_WHATSAPP_NUMBERS', { infer: true }) ?? 2;
    const extraNumbers = Math.max(0, phoneCount - freeNumbers);

    if (extraNumbers > 0) {
      const numberPriceNgn = this.config.get('EXTRA_NUMBER_PRICE_NGN', { infer: true }) ?? 1500;
      const totalChargeNgn = extraNumbers * numberPriceNgn;

      const dedupKey = `monthly_EXTRA_WHATSAPP_NUMBER_${businessId}_${year}_${month}`;
      await this.metering.recordUsage({
        businessId,
        serviceKey: 'EXTRA_WHATSAPP_NUMBER',
        quantity: extraNumbers,
        metadata: { phoneCount, freeNumbers, numberPriceNgn },
        dedupKey,
      });

      this.logger.log(
        `Billed EXTRA_WHATSAPP_NUMBER for business=${businessId}: ${extraNumbers} extra numbers (${phoneCount} total) = ₦${totalChargeNgn}`,
      );
    }
  }

  /**
   * Daily auto-payout check. Finds businesses that are live, BVN-verified,
   * have positive balance > minimum, and haven't withdrawn in AUTO_PAYOUT_DAYS.
   * Automatically creates withdrawal requests for them.
   */
  private async checkAutoPayouts(now: Date): Promise<void> {
    const AUTO_PAYOUT_DAYS = this.config.get('AUTO_PAYOUT_DAYS', {
      infer: true,
    }) ?? 60;
    const MIN_BALANCE = this.config.get('MIN_WITHDRAWAL_BALANCE_NGN', {
      infer: true,
    }) ?? 1000;
    const cutoff = new Date(now.getTime() - AUTO_PAYOUT_DAYS * 24 * 60 * 60 * 1000);

    // Find businesses that:
    // 1. Are live + BVN verified
    // 2. Have no withdrawal in the last AUTO_PAYOUT_DAYS
    // 3. Have positive balance > MIN_BALANCE
    const businesses = await this.prisma.business.findMany({
      where: {
        isLive: true,
        bvnVerified: true,
        bankName: { not: null }, // has bank details
      },
      select: { id: true, bankName: true, bankAccountLast4: true },
    });

    for (const biz of businesses) {
      try {
        // Check last withdrawal date
        const db = this.prisma as any;
        const lastWithdrawal = await db.withdrawalRequest.findFirst({
          where: {
            businessId: biz.id,
            status: { in: ['COMPLETED', 'PENDING_AUTO', 'PENDING_REVIEW', 'APPROVED'] },
          },
          orderBy: { requestedAt: 'desc' },
          select: { requestedAt: true },
        });

        if (lastWithdrawal && lastWithdrawal.requestedAt > cutoff) continue;

        // Check balance
        const bal = await this.balance.getBalance(biz.id);
        if (bal.netAvailable <= MIN_BALANCE) continue;

        // Auto-create withdrawal request
        this.logger.log(
          `Auto-payout for business ${biz.id}: ₦${bal.netAvailable - MIN_BALANCE}`,
        );
        await this.withdrawals.createAutoPayoutRequest(
          biz.id,
          bal.netAvailable - MIN_BALANCE,
        );
      } catch (err) {
        this.logger.error(
          `Auto-payout failed for ${biz.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }
}
