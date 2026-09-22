import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/dto/notification-type.enum';
import { CustomerNotifyQueue } from '../queue/customer-notify.queue';

const FOLLOWUP_AFTER_HOURS = 2; // nudge the business ~2h after an unpaid order
const SCAN_INTERVAL_MS = 30 * 60 * 1000; // scan every 30 min
const BATCH = 50;

function formatNaira(n: number | string): string {
  return `₦${Number(n).toLocaleString('en-NG')}`;
}

/**
 * Re-engagement — owner escalation. Scans for CONFIRMED-but-unpaid orders and
 * pings the BUSINESS to follow up personally (call / WhatsApp). A human touch
 * converts far better than another ignorable bot message, and routing it to the
 * owner (not the customer) sidesteps WhatsApp's marketing-template rules entirely
 * — so it works today with no Meta gating. One nudge per order
 * (`followUpNotifiedAt`). setInterval = single-instance (fine for the always-on
 * Lightsail instance); move to a BullMQ repeatable if the backend ever scales out.
 */
@Injectable()
export class OrderFollowupSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderFollowupSchedulerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly customerNotify: CustomerNotifyQueue,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), SCAN_INTERVAL_MS);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const cutoff = new Date(Date.now() - FOLLOWUP_AFTER_HOURS * 3600_000);
      const orders = await this.prisma.order.findMany({
        where: {
          paymentStatus: 'PENDING',
          orderStatus: { in: ['DRAFT', 'AWAITING_PAYMENT'] },
          followUpNotifiedAt: null,
          createdAt: { lt: cutoff },
        },
        orderBy: { createdAt: 'asc' },
        take: BATCH,
        select: {
          id: true,
          businessId: true,
          conversationId: true,
          customerName: true,
          customerPhone: true,
          totalAmount: true,
          createdAt: true,
          items: { select: { productName: true, unitPrice: true, quantity: true } },
          business: { select: { aiFollowupEnabled: true } },
        },
      });
      if (!orders.length) return;

      const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
      let nudged = 0;
      for (const order of orders) {
        try {
          const itemsText = order.items
            .map((i) => `- ${i.quantity}× ${i.productName} (${formatNaira(Number(i.unitPrice))} each)`)
            .join('\n');
          const hoursPending = Math.max(
            1,
            Math.round((Date.now() - order.createdAt.getTime()) / 3600_000),
          );
          await this.notifications.send(order.businessId, NotificationType.ORDER_FOLLOWUP, null, {
            customerName: order.customerName,
            customerPhone: order.customerPhone,
            amount: Number(order.totalAmount),
            orderId: order.id,
            itemsText,
            hoursPending,
            dashboardUrl: frontendUrl ? `${frontendUrl}/orders/${order.id}` : undefined,
          });
          await this.prisma.order.update({
            where: { id: order.id },
            data: { followUpNotifiedAt: new Date() },
          });

          // Optional in-window AI nudge to the CUSTOMER (business opt-in). The
          // worker skips it if the 24h window is closed (free-form is window-only),
          // so the owner escalation above stays the primary, always-on channel.
          if (order.business?.aiFollowupEnabled) {
            await this.customerNotify.enqueue({
              businessId: order.businessId,
              customerPhone: order.customerPhone,
              conversationId: order.conversationId,
              text:
                `Hi! Just a friendly reminder about your order (${formatNaira(Number(order.totalAmount))}) — ` +
                `it's still waiting for payment. Would you like to complete it? Reply here and I'll help you finish up. 🛍️`,
              requireOpenWindow: true,
              kind: 'followup-nudge',
            });
          }

          nudged++;
        } catch (err) {
          this.logger.warn(`follow-up nudge failed for order ${order.id}: ${(err as Error).message}`);
        }
      }
      if (nudged) this.logger.log(`order follow-up: nudged ${nudged} unpaid order(s)`);
    } catch (err) {
      this.logger.warn(`order follow-up scan failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
