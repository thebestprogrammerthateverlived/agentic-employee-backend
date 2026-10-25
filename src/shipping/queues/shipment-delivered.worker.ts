import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { PrismaService } from '../../common/services/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationType } from '../../notifications/dto/notification-type.enum';
import { BULLMQ_CONNECTION } from '../../queue/constants';
import { OutboundNotificationService } from '../../whatsapp/outbound-notification.service';
import {
  SHIPMENT_DELIVERED_QUEUE_NAME,
  ShipmentDeliveredPayload,
} from './shipment-delivered.queue';

/**
 * Consumes `shipment.delivered` jobs published by the shipping webhook on the
 * first DELIVERED transition. Sends the customer's WhatsApp delivery
 * confirmation (with tracking number) and emails the owner. Both sends are
 * wrapped in try/catch so one channel failing never blocks the other.
 *
 * MVP note: on a BullMQ retry the customer/owner could receive a duplicate
 * notification. We accept that for now (same trade-off as OrderPaidWorker).
 */
@Injectable()
export class ShipmentDeliveredWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ShipmentDeliveredWorker.name);
  private worker!: Worker<ShipmentDeliveredPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    // Window-aware customer send (free-form inside 24h, owner template outside).
    private readonly outboundNotifications: OutboundNotificationService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<ShipmentDeliveredPayload>(
      SHIPMENT_DELIVERED_QUEUE_NAME,
      async (job) => this.process(job),
      { connection: this.connection, concurrency: 5 },
    );

    this.worker.on('failed', (job, err) =>
      this.logger.error(
        `shipment.delivered job ${job?.id} failed after ${job?.attemptsMade}: ${err.message}`,
      ),
    );

    this.logger.log('ShipmentDeliveredWorker started (concurrency=5)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }

  private async process(job: Job<ShipmentDeliveredPayload>): Promise<void> {
    const shipment = await this.prisma.shipment.findUnique({
      where: { id: job.data.shipmentId },
      include: {
        business: {
          select: {
            businessName: true,
            ownerEmail: true,
            ownerName: true,
          },
        },
        order: {
          select: {
            id: true,
            conversationId: true,
            customerPhone: true,
            customerName: true,
          },
        },
      },
    });
    if (!shipment) {
      this.logger.warn(`shipment.delivered: shipment ${job.data.shipmentId} not found`);
      return;
    }

    const customerPhone = shipment.order?.customerPhone;
    const customerName = shipment.order?.customerName ?? 'Customer';

    if (customerPhone) {
      try {
        const orderShort = shipment.order
          ? shipment.order.id.slice(-6).toUpperCase()
          : '';
        // Delivery often lands days after the customer's last message — outside
        // the 24h window. Window-aware send: free-form inside, the owner's
        // approved SHIPMENT_DELIVERED template ({{1}} order #) outside.
        await this.outboundNotifications.sendCustomerTransactional({
          businessId: shipment.businessId,
          conversationId: shipment.order!.conversationId,
          customerPhone,
          event: 'SHIPMENT_DELIVERED',
          freeFormText:
            `Your order has been delivered. ` +
            `Tracking: ${shipment.trackingNumber}. ` +
            `Thank you for shopping with ${shipment.business.businessName}.`,
          templateParams: orderShort ? [orderShort] : undefined,
        });
      } catch (err) {
        this.logger.error(
          `Customer WA notify failed for shipment ${shipment.id}: ${(err as Error).message}`,
        );
      }
    } else {
      this.logger.debug(
        `shipment ${shipment.id} has no order/customer phone — skipping WA notify`,
      );
    }

    try {
      const orderRef = shipment.order
        ? `#${shipment.order.id.slice(-6).toUpperCase()}`
        : '(no linked order)';
      await this.notifications.send(
        shipment.businessId,
        NotificationType.SHIPMENT_DELIVERED,
        null,
        {
          orderRef,
          customerName,
          trackingNumber: shipment.trackingNumber,
          carrier: shipment.providerId,
          shipmentId: shipment.id,
        },
      );
    } catch (err) {
      this.logger.error(
        `Owner SHIPMENT_DELIVERED notification failed for shipment ${shipment.id}: ${(err as Error).message}`,
      );
    }
  }
}
