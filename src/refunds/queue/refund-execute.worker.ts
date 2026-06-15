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
import { NotificationType } from '../../notifications/dto/notification-type.enum';
import { NotificationsService } from '../../notifications/notifications.service';
// Automated FLW refund disabled — keeping import for when we re-enable.
// import {
//   PAYMENT_PROVIDER,
//   PaymentProvider,
// } from '../../payment/interfaces/payment-provider.interface';
import {
  BULLMQ_CONNECTION,
  REFUND_EXECUTE_QUEUE_NAME,
} from '../../queue/constants';
import type { RefundExecutePayload } from './refund-execute.queue';

/**
 * Consumes `refund.execute` jobs published by RefundsService.approve().
 *
 * CURRENT BEHAVIOUR (automated FLW refund disabled):
 * Notifies the business owner that a refund has been approved and they should
 * handle the money transfer manually (direct bank transfer to customer).
 *
 * Automated Flutterwave refund execution is commented out below. It will be
 * re-enabled when the payment model switches from instant-split to
 * escrow-then-payout (so platform holds funds long enough to issue refunds
 * without loss to either party).
 */
@Injectable()
export class RefundExecuteWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RefundExecuteWorker.name);
  private worker!: Worker<RefundExecutePayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<RefundExecutePayload>(
      REFUND_EXECUTE_QUEUE_NAME,
      async (job) => this.process(job),
      { connection: this.connection, concurrency: 3 },
    );

    this.worker.on('failed', (job, err) =>
      this.logger.error(
        `refund.execute job ${job?.id} failed after ${job?.attemptsMade}: ${err.message}`,
      ),
    );

    this.logger.log('RefundExecuteWorker started (owner-manual mode)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }

  private async process(job: Job<RefundExecutePayload>): Promise<void> {
    const { refundRequestId } = job.data;

    const refund = await this.prisma.refundRequest.findUnique({
      where: { id: refundRequestId },
      include: {
        order: {
          include: {
            payment: true,
            business: {
              select: {
                businessName: true,
                ownerName: true,
                ownerEmail: true,
              },
            },
          },
        },
      },
    });

    if (!refund) {
      this.logger.warn(`refund.execute: unknown refundRequestId ${refundRequestId}`);
      return;
    }
    if (refund.status === 'EXECUTED') {
      this.logger.debug(`refund.execute: ${refundRequestId} already EXECUTED`);
      return;
    }

    // Owner-manual mode: mark as APPROVED (owner handles money transfer
    // directly to customer) and notify them with the details.
    const decision = (refund.ownerDecision as Record<string, unknown> | null) ?? {};
    const proposal = (refund.agentProposal as Record<string, unknown> | null) ?? {};
    const modifiedAmount =
      typeof decision.modifiedAmount === 'number'
        ? (decision.modifiedAmount as number)
        : undefined;
    const proposalAmount =
      typeof proposal.amount === 'number' ? (proposal.amount as number) : undefined;
    const amount = modifiedAmount ?? proposalAmount;

    try {
      await this.notifications.send(
        refund.businessId,
        NotificationType.REFUND_ESCALATED,
        null,
        {
          orderId: refund.orderId,
          customerName: refund.order.customerName ?? undefined,
          customerPhone: refund.order.customerPhone,
          amount: amount ?? 0,
          businessName: refund.order.business.businessName,
          reason: 'Refund approved — please transfer the refund to the customer directly.',
          failed: true,
        },
      );

      this.logger.log(
        `[REFUND] Owner notified to handle refund manually: refund=${refund.id} order=${refund.orderId} amount=${amount}`,
      );
    } catch (err) {
      this.logger.warn(
        `REFUND notification failed for ${refund.id}: ${(err as Error).message}`,
      );
    }
  }
}

// --- COMMENTED OUT: Automated Flutterwave refund execution ---
// Re-enable when payment model switches to escrow-then-payout.
//
// private async processAutomatedRefund(job: Job<RefundExecutePayload>): Promise<void> {
//   const { refundRequestId } = job.data;
//   const refund = await this.prisma.refundRequest.findUnique({
//     where: { id: refundRequestId },
//     include: { order: { include: { payment: true, business: { select: { businessName: true, ownerName: true, ownerEmail: true } } } } },
//   });
//   if (!refund) return;
//   if (refund.status === 'EXECUTED') return;
//   const payment = refund.order.payment;
//   if (!payment) { await this.failAndAlert(refund.id, refund.businessId, refund.order.business.businessName, refund.order.customerName, refund.order.customerPhone, 'No payment record.'); return; }
//   const rawPayment = payment as unknown as Record<string, unknown>;
//   const flwTxId = rawPayment.flwTransactionId as string | undefined;
//   if (!flwTxId) { await this.failAndAlert(refund.id, refund.businessId, refund.order.business.businessName, refund.order.customerName, refund.order.customerPhone, 'Missing flwTransactionId.'); return; }
//   const decision = (refund.ownerDecision as Record<string, unknown> | null) ?? {};
//   const proposal = (refund.agentProposal as Record<string, unknown> | null) ?? {};
//   const amount = (typeof decision.modifiedAmount === 'number' ? decision.modifiedAmount : undefined) ?? (typeof proposal.amount === 'number' ? proposal.amount : undefined);
//   try {
//     const result = await this.provider.refundTransaction(flwTxId, amount, `Refund for order ${refund.orderId}`);
//     await this.prisma.refundRequest.update({ where: { id: refund.id }, data: { flutterwaveRefundId: result.refundId, status: result.status === 'COMPLETED' ? 'EXECUTED' : 'APPROVED', executedAt: result.status === 'COMPLETED' ? new Date() : undefined } });
//     if (result.status === 'COMPLETED') {
//       await this.notifications.send(refund.businessId, NotificationType.REFUND_EXECUTED, null, { customerName: refund.order.customerName, customerPhone: refund.order.customerPhone, amount: amount ?? 0, refundId: result.refundId, orderId: refund.orderId, businessName: refund.order.business.businessName });
//     }
//   } catch (err) {
//     await this.failAndAlert(refund.id, refund.businessId, refund.order.business.businessName, refund.order.customerName, refund.order.customerPhone, (err as Error).message);
//     throw err;
//   }
// }
//
// private async failAndAlert(refundRequestId: string, businessId: string, businessName: string, customerName: string | null, customerPhone: string, reason: string): Promise<void> {
//   await this.prisma.refundRequest.update({ where: { id: refundRequestId }, data: { status: 'FAILED', ownerDecision: { executionError: reason } as object } });
//   await this.notifications.send(businessId, NotificationType.REFUND_ESCALATED, null, { failed: true, orderId: refundRequestId, reason, customerName, customerPhone, businessName });
// }
