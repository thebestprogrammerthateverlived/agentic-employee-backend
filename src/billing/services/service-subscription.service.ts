import { Injectable, Logger, NotFoundException } from '@nestjs/common';

import { PrismaService } from '../../common/services/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationType } from '../../notifications/dto/notification-type.enum';

/**
 * Manages which services a business has enabled. Keeps history by soft-
 * disabling (setting disabledAt) rather than deleting rows.
 */
@Injectable()
export class ServiceSubscriptionService {
  private readonly logger = new Logger(ServiceSubscriptionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Enable a service for a business. Snapshots the current price from the
   * Service table so billing is deterministic even if the catalog changes.
   */
  async enable(
    businessId: string,
    serviceKey: string,
    phoneNumberId?: string,
  ) {
    // Cast: billing models added by migration; generated client doesn't have
    // them until `prisma generate` runs.
    const db = this.prisma as any;

    const service = await db.service.findUnique({
      where: { key: serviceKey },
    });
    if (!service || !service.active) {
      throw new NotFoundException(
        `Service '${serviceKey}' not found or inactive`,
      );
    }

    // Use the per-use unit price or the flat monthly price, whichever is set.
    const snapshotPrice = service.unitPriceNgn ?? service.flatPriceNgn ?? 0;

    const row = await db.businessService.upsert({
      where: {
        businessId_serviceKey_phoneNumberId: {
          businessId,
          serviceKey,
          phoneNumberId: phoneNumberId ?? '',
        },
      },
      update: {
        disabledAt: null,
        priceSnapshotNgn: snapshotPrice,
        enabledAt: new Date(),
      },
      create: {
        businessId,
        serviceKey,
        phoneNumberId: phoneNumberId ?? null,
        priceSnapshotNgn: snapshotPrice,
      },
    });

    this.notifications
      .send(businessId, NotificationType.SERVICE_ENABLED, null, {
        serviceKey,
        serviceName: service.name,
      } as never)
      .catch((err: Error) =>
        this.logger.warn(
          `Failed to send SERVICE_ENABLED notification: ${err.message}`,
        ),
      );

    return row;
  }

  /**
   * Soft-disable a service (set disabledAt, keep history).
   */
  async disable(
    businessId: string,
    serviceKey: string,
    phoneNumberId?: string,
  ) {
    const db = this.prisma as any;

    const existing = await db.businessService.findFirst({
      where: {
        businessId,
        serviceKey,
        disabledAt: null,
        ...(phoneNumberId ? { phoneNumberId } : {}),
      },
    });

    if (!existing) {
      throw new NotFoundException(
        `Active subscription for '${serviceKey}' not found`,
      );
    }

    const updated = await db.businessService.update({
      where: { id: existing.id },
      data: { disabledAt: new Date() },
    });

    this.notifications
      .send(businessId, NotificationType.SERVICE_DISABLED, null, {
        serviceKey,
      } as never)
      .catch((err: Error) =>
        this.logger.warn(
          `Failed to send SERVICE_DISABLED notification: ${err.message}`,
        ),
      );

    return updated;
  }

  /**
   * Check whether a service is currently enabled for a business.
   */
  async isEnabled(
    businessId: string,
    serviceKey: string,
    phoneNumberId?: string,
  ): Promise<boolean> {
    const count = await (this.prisma as any).businessService.count({
      where: {
        businessId,
        serviceKey,
        disabledAt: null,
        ...(phoneNumberId ? { phoneNumberId } : {}),
      },
    });
    return count > 0;
  }

  /**
   * List all currently enabled services for a business.
   */
  async getEnabledServices(businessId: string) {
    return (this.prisma as any).businessService.findMany({
      where: { businessId, disabledAt: null },
    });
  }
}
