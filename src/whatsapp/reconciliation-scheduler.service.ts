import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/dto/notification-type.enum';
import { PrismaService } from '../common/services/prisma.service';
import { MetaGraphService } from './meta-graph.service';
import { PhoneLifecycleService } from './phone-lifecycle.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';

@Injectable()
export class ReconciliationSchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(ReconciliationSchedulerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly intervalMs = 24 * 60 * 60 * 1000; // 24 hours

  constructor(
    private readonly prisma: PrismaService,
    private readonly credResolver: WhatsappCredentialResolver,
    private readonly lifecycle: PhoneLifecycleService,
    private readonly meta: MetaGraphService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let total = 0;
    let failed = 0;
    try {
      const businessIds = await this.credResolver.listConnectedBusinessIds();
      total = businessIds.length;

      for (const businessId of businessIds) {
        try {
          await this.reconcileBusiness(businessId);
        } catch (err) {
          failed++;
          this.logger.warn(
            `reconciliation failed for business=${businessId}: ${(err as Error).message}`,
          );
        }
      }

      if (total > 0) {
        this.logger.log(
          `nightly reconciliation complete: ${total} businesses, ${failed} failed`,
        );
      }
    } catch (err) {
      this.logger.error(
        `reconciliation tick failed: ${(err as Error).message}`,
      );
    } finally {
      this.running = false;
    }
  }

  private async reconcileBusiness(businessId: string): Promise<void> {
    const creds = await this.credResolver.getCredentialsForBusiness(businessId);
    if (!creds) return;

    const issues: string[] = [];

    // 1. Token health
    const tokenCheck = await this.lifecycle.verifyToken(
      creds.phoneNumberId,
      creds.token,
    );
    if (!tokenCheck.valid) {
      issues.push(`Access token is invalid or expired: ${tokenCheck.error ?? 'unknown'}`);
      await this.sendReconciliationAlert(businessId, null, issues);
      return; // skip rest — all further API calls will fail
    }

    // 2. Subscription check
    const subCheck = await this.lifecycle.reconcileSubscription(
      creds.wabaId,
      creds.token,
    );
    if (!subCheck.subscribed) {
      try {
        await this.meta.subscribeApp({
          wabaId: creds.wabaId,
          accessToken: creds.token,
        });
        this.logger.log(
          `re-subscribed app for business=${businessId} waba=${creds.wabaId}`,
        );
      } catch (err) {
        issues.push(
          `App not subscribed to webhooks and re-subscribe failed: ${(err as Error).message}`,
        );
      }
    }

    // 3. Per-PhoneNumber reconciliation
    const phoneNumbers = await this.prisma.phoneNumber.findMany({
      where: { whatsappAccount: { businessId } },
      select: { id: true, phoneNumberId: true, displayPhone: true },
    });

    for (const pn of phoneNumbers) {
      try {
        const result = await this.lifecycle.reconcilePhoneNumber(
          pn.id,
          pn.phoneNumberId,
          creds.token,
        );
        if (result.drifts.length > 0) {
          this.logger.log(
            `reconciled drifts for phone=${pn.displayPhone ?? pn.phoneNumberId}: ${result.drifts.join(', ')}`,
          );
        }
      } catch (err) {
        issues.push(
          `Phone ${pn.displayPhone ?? pn.phoneNumberId} reconciliation failed: ${(err as Error).message}`,
        );
      }
    }

    if (issues.length > 0) {
      const displayPhone = phoneNumbers[0]?.displayPhone ?? null;
      await this.sendReconciliationAlert(businessId, displayPhone, issues);
    }
  }

  private async sendReconciliationAlert(
    businessId: string,
    phoneNumber: string | null,
    issues: string[],
  ): Promise<void> {
    try {
      await this.notifications.send(
        businessId,
        NotificationType.RECONCILIATION_ALERT,
        null,
        { phoneNumber: phoneNumber ?? undefined, issues },
      );
    } catch (err) {
      this.logger.warn(
        `failed to send reconciliation alert for business=${businessId}: ${(err as Error).message}`,
      );
    }
  }
}
