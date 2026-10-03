import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';

import { PrismaService } from '../../common/services/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationType } from '../../notifications/dto/notification-type.enum';
import { BillingDunningQueue } from '../billing-dunning.queue';

/**
 * Handles card charge retry logic (dunning) when charges fail.
 *
 * Flow:
 * 1. Hard decline: skip retries, notify owner to update card
 * 2. Soft decline attempt 1: retry in DUNNING_RETRY_1_DAYS (default 3)
 * 3. Soft decline attempt 2: retry in DUNNING_RETRY_2_DAYS (default 5) + notify to update card
 * 4. Soft decline attempt 3: degrade services (pause expensive features)
 * 5. After DUNNING_SUSPEND_DAYS (default 14): full suspension
 */
@Injectable()
export class DunningService {
  private readonly logger = new Logger(DunningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Inject(forwardRef(() => BillingDunningQueue))
    private readonly dunningQueue: BillingDunningQueue,
  ) {}

  /**
   * Start dunning process after a card charge failure.
   * Called by CardService (or directly by billing scheduler) when a charge fails.
   */
  async startDunning(
    businessId: string,
    amountNgn: number,
    declineType: string | null,
    flwResponseCode?: string,
  ): Promise<{ dunningAttemptId: string; retryDelayMs: number } | null> {
    // Hard decline: no retries, immediate notify to update card
    if (declineType === 'hard') {
      this.logger.warn(
        `[dunning] Hard decline for business ${businessId} — skipping retries`,
      );
      await this.notifications.send(businessId, NotificationType.CARD_UPDATE_REQUIRED, null, {
        reason: 'Your card was permanently declined. Please add a new payment method.',
        amountNgn,
      });
      return null;
    }

    // Create DunningAttempt record
    const retryDelayMs = this.getRetryDays(1) * 24 * 60 * 60 * 1000;
    const attempt = await this.prisma.dunningAttempt.create({
      data: {
        businessId,
        amountNgn,
        attemptNumber: 1,
        declineType,
        flwResponseCode,
        nextRetryAt: new Date(Date.now() + retryDelayMs),
      },
    });

    // Send initial notification
    await this.notifications.send(businessId, NotificationType.CARD_CHARGE_FAILED, null, {
      amountNgn,
      attemptNumber: 1,
      nextRetryDays: this.getRetryDays(1),
    });

    this.logger.log(
      `[dunning] Started dunning for business ${businessId}, attempt ${attempt.id}, retry in ${this.getRetryDays(1)}d`,
    );

    return { dunningAttemptId: attempt.id, retryDelayMs };
  }

  /**
   * Handle the result of a retry charge attempt.
   * Called by the dunning worker after CardService.chargeCard().
   */
  async handleChargeResult(
    dunningAttemptId: string,
    success: boolean,
    declineType?: string,
  ): Promise<void> {
    const attempt = await this.prisma.dunningAttempt.findUnique({
      where: { id: dunningAttemptId },
    });

    if (!attempt || attempt.resolvedAt) {
      this.logger.debug(
        `[dunning] Attempt ${dunningAttemptId} not found or already resolved`,
      );
      return;
    }

    if (success) {
      await this.prisma.dunningAttempt.update({
        where: { id: dunningAttemptId },
        data: { resolvedAt: new Date() },
      });
      // Resume services if paused
      await this.resumeServices(attempt.businessId);
      this.logger.log(
        `[dunning] Charge succeeded for business ${attempt.businessId}, dunning resolved`,
      );
      return;
    }

    // Failed again — escalate based on attempt number
    const nextAttempt = attempt.attemptNumber + 1;
    this.logger.warn(
      `[dunning] Charge failed again for business ${attempt.businessId}, attempt ${nextAttempt}`,
    );

    if (nextAttempt === 2) {
      // Second failure: retry in RETRY_2 days + notify to update card
      const retryDelayMs = this.getRetryDays(2) * 24 * 60 * 60 * 1000;
      await this.prisma.dunningAttempt.update({
        where: { id: dunningAttemptId },
        data: {
          attemptNumber: nextAttempt,
          declineType,
          nextRetryAt: new Date(Date.now() + retryDelayMs),
        },
      });
      await this.notifications.send(
        attempt.businessId,
        NotificationType.CARD_UPDATE_REQUIRED,
        null,
        {
          amountNgn: attempt.amountNgn,
          daysUntilDegradation: this.getRetryDays(2),
        },
      );
      // Re-enqueue for the next retry
      await this.dunningQueue.enqueueRetry(dunningAttemptId, retryDelayMs);
      return;
    } else if (nextAttempt === 3) {
      // Third failure: degrade services (pause expensive features)
      const suspendDelayMs = this.getSuspendDays() * 24 * 60 * 60 * 1000;
      await this.prisma.dunningAttempt.update({
        where: { id: dunningAttemptId },
        data: {
          attemptNumber: nextAttempt,
          declineType,
          nextRetryAt: new Date(Date.now() + suspendDelayMs),
        },
      });
      await this.pauseServices(
        attempt.businessId,
        'Card charge failed 3 times — services degraded',
      );
      // Schedule final check for full suspension
      await this.dunningQueue.enqueueRetry(dunningAttemptId, suspendDelayMs);
      return;
    } else {
      // Beyond 3: full suspension (services already paused, just notify)
      await this.prisma.dunningAttempt.update({
        where: { id: dunningAttemptId },
        data: { attemptNumber: nextAttempt, declineType },
      });
      await this.notifications.send(
        attempt.businessId,
        NotificationType.SERVICES_SUSPENDED,
        null,
        {
          amountNgn: attempt.amountNgn,
        },
      );
      this.logger.error(
        `[dunning] Full suspension for business ${attempt.businessId} after ${nextAttempt} failed attempts`,
      );
    }
  }

  /**
   * Pause all paid services for a business (degrades to free tier).
   * Sets Business.servicesPausedAt and disables all BusinessService rows.
   */
  async pauseServices(businessId: string, reason: string): Promise<void> {
    await this.prisma.business.update({
      where: { id: businessId },
      data: { servicesPausedAt: new Date(), servicesPausedReason: reason },
    });

    // Disable all paid BusinessService rows (cast for billing models not yet in generated client)
    await (this.prisma as any).businessService.updateMany({
      where: { businessId, disabledAt: null },
      data: { disabledAt: new Date() },
    });

    await this.notifications.send(businessId, NotificationType.SERVICES_DEGRADED, null, {
      reason,
    });

    this.logger.warn(`[dunning] Services paused for business ${businessId}: ${reason}`);
  }

  /**
   * Resume services after successful payment (clears pause flag).
   */
  async resumeServices(businessId: string): Promise<void> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { servicesPausedAt: true },
    });

    if (!biz?.servicesPausedAt) {
      return; // Not paused, nothing to do
    }

    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        servicesPausedAt: null,
        servicesPausedReason: null,
      },
    });

    // Re-enable services (cast for billing models)
    await (this.prisma as any).businessService.updateMany({
      where: { businessId },
      data: { disabledAt: null },
    });

    await this.notifications.send(businessId, NotificationType.SERVICES_RESUMED, null, {});

    this.logger.log(`[dunning] Services resumed for business ${businessId}`);
  }

  private getRetryDays(attempt: number): number {
    if (attempt === 1) {
      return parseInt(process.env.DUNNING_RETRY_1_DAYS ?? '3', 10);
    }
    return parseInt(process.env.DUNNING_RETRY_2_DAYS ?? '5', 10);
  }

  private getSuspendDays(): number {
    return parseInt(process.env.DUNNING_SUSPEND_DAYS ?? '14', 10);
  }
}
