import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/dto/notification-type.enum';
import { ReceiptSendQueue } from '../receipts/queue/receipt-send.queue';
import { OutboundNotificationService } from '../whatsapp/outbound-notification.service';
import { BULLMQ_CONNECTION, ORDER_PAID_QUEUE_NAME } from './constants';
import type { OrderPaidJobPayload } from './order-paid-job.types';

// MVP money formatter — orders are NGN-only at MVP (Phase 2 widens to USD via
// the Stripe Connect provider).
const formatNaira = (n: number | { toString(): string }): string =>
  `₦${Number(n).toLocaleString('en-NG')}`;

type OrderItemForNotify = {
  quantity: number;
  productName: string;
  unitPrice: number | { toString(): string };
};

type OrderForNotify = {
  id: string;
  businessId: string;
  conversationId: string;
  customerPhone: string;
  customerName: string | null;
  deliveryAddress: string | null;
  totalAmount: number | { toString(): string };
  items: OrderItemForNotify[];
  business: {
    businessName: string;
    ownerEmail: string;
    ownerName: string;
  };
};

/**
 * Consumes `order.paid` jobs published by the Flutterwave webhook on the first
 * PAID transition. Sends the customer's WhatsApp confirmation and emails the
 * owner. Both sends are wrapped in try/catch so one channel failing never
 * blocks the other.
 *
 * MVP note: on a BullMQ retry the customer/owner could receive a duplicate
 * confirmation. We accept that for now; a future schema field (e.g.
 * `customerNotifiedAt`) gates re-sends.
 */
@Injectable()
export class OrderPaidWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderPaidWorker.name);
  private worker!: Worker<OrderPaidJobPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly receiptQueue: ReceiptSendQueue,
    private readonly config: ConfigService<EnvConfig, true>,
    // Window-aware customer send: free-form inside 24h, owner-approved template
    // outside it (or skip when the owner hasn't opted in).
    private readonly outboundNotifications: OutboundNotificationService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<OrderPaidJobPayload>(
      ORDER_PAID_QUEUE_NAME,
      async (job) => this.process(job),
      { connection: this.connection, concurrency: 5 },
    );

    this.worker.on('failed', (job, err) =>
      this.logger.error(
        `order.paid job ${job?.id} failed after ${job?.attemptsMade}: ${err.message}`,
      ),
    );

    this.logger.log('OrderPaidWorker started (concurrency=5)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }

  private async process(job: Job<OrderPaidJobPayload>): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: job.data.orderId },
      include: {
        items: true,
        business: {
          select: {
            businessName: true,
            ownerEmail: true,
            ownerName: true,
          },
        },
      },
    });
    if (!order) {
      this.logger.warn(`order.paid: order ${job.data.orderId} not found`);
      return;
    }

    try {
      await this.notifyCustomer(order as OrderForNotify);
    } catch (err) {
      this.logger.error(
        `Customer WA notify failed for ${order.id}: ${(err as Error).message}`,
      );
    }

    try {
      await this.notifyOwner(order as OrderForNotify);
    } catch (err) {
      this.logger.error(
        `Owner email notify failed for ${order.id}: ${(err as Error).message}`,
      );
    }

    // Enqueue receipt PDF auto-email. Customer email isn't on the schema yet —
    // the worker silently skips when `customerEmail` is undefined.
    try {
      await this.receiptQueue.enqueue({
        orderId: order.id,
        businessId: order.businessId,
        customerEmail: undefined,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to enqueue receipt.send for ${order.id}: ${(err as Error).message}`,
      );
    }
  }

  private async notifyCustomer(order: OrderForNotify): Promise<void> {
    const lines = order.items
      .map(
        (i) =>
          `• ${i.quantity}× ${i.productName} — ${formatNaira(Number(i.unitPrice))}`,
      )
      .join('\n');
    const orderShort = order.id.slice(-6).toUpperCase();
    const total = formatNaira(Number(order.totalAmount));
    const address = order.deliveryAddress?.trim();
    const deliverLine = address
      ? `📍 Delivering to: ${address}\n\n` +
        `${order.business.businessName} will arrange delivery and keep you posted. 🚚`
      : `${order.business.businessName} will be in touch about delivery. 🚚`;
    const body =
      `✅ Payment received! Order #${orderShort}\n\n` +
      `${lines}\n\n` +
      `Total: ${total}\n\n` +
      deliverLine;

    // Payment webhooks can land hours after the customer's last message — i.e.
    // outside the 24h window. The window-aware sender uses free-form text when
    // the window is open, and the owner's approved ORDER_PAID template
    // ({{1}} order #, {{2}} total) when it's closed (or skips if not opted in).
    await this.outboundNotifications.sendCustomerTransactional({
      businessId: order.businessId,
      conversationId: order.conversationId,
      customerPhone: order.customerPhone,
      event: 'ORDER_PAID',
      freeFormText: body,
      templateParams: [orderShort, total],
    });
  }

  private async notifyOwner(order: OrderForNotify): Promise<void> {
    const itemsText = order.items
      .map(
        (i) =>
          `- ${i.quantity}× ${i.productName} (${formatNaira(Number(i.unitPrice))} each)`,
      )
      .join('\n');

    // Pre-build the dashboard deep link here (template stays config-free). The
    // order page is also where the owner downloads/emails the receipt PDF.
    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const dashboardUrl = frontendUrl
      ? `${frontendUrl}/orders/${order.id}`
      : undefined;

    await this.notifications.send(
      order.businessId,
      NotificationType.ORDER_PAID,
      null,
      {
        customerName: order.customerName,
        customerPhone: order.customerPhone,
        amount: Number(order.totalAmount),
        orderId: order.id,
        itemsText,
        deliveryAddress: order.deliveryAddress,
        dashboardUrl,
      },
    );
  }
}
