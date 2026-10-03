import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  Post,
  UnauthorizedException,
} from '@nestjs/common';

import { OrderPaidQueue } from '../queue/order-paid.queue';
import { RefundsService } from '../refunds/refunds.service';
import {
  PAYMENT_PROVIDER,
  PaymentProvider,
} from './interfaces/payment-provider.interface';
import { PaymentAccountService } from './payment-account.service';
import { PaymentService } from './payment.service';
import { WithdrawalService } from '../billing/services/withdrawal.service';

/**
 * Flutterwave webhook. The `verif-hash` header is a STATIC dashboard secret
 * (not a body HMAC) — so unlike the Meta webhook we don't need raw-body access;
 * the provider does a constant-time string compare against FLUTTERWAVE_WEBHOOK_HASH.
 *
 * Flow per event:
 *   1. Verify the header.
 *   2. Ignore everything except `charge.completed` with `status: "successful"`.
 *   3. Re-verify the transaction server-side via /transactions/{id}/verify —
 *      never trust the payload alone.
 *   4. Route by tx_ref prefix:
 *        - "setup-…"  → setup-fee activation gate (flip isLive).
 *        - "order-…"  → order paid + atomic stock decrement.
 *
 * Always returns 200 — both branches are idempotent so retries are safe.
 */
@Controller('webhook/payments')
export class PaymentWebhookController {
  private readonly logger = new Logger(PaymentWebhookController.name);

  constructor(
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    private readonly account: PaymentAccountService,
    private readonly payments: PaymentService,
    private readonly orderPaid: OrderPaidQueue,
    // @Global() RefundsModule means no module import needed; we inject the
    // service directly for the refund.completed branch.
    private readonly refunds: RefundsService,
    // BillingModule is exported from the main module, so WithdrawalService is available
    private readonly withdrawals: WithdrawalService,
  ) {}

  @Post('flutterwave')
  @HttpCode(HttpStatus.OK)
  async handleFlutterwave(
    @Headers('verif-hash') signature: string | undefined,
    @Body()
    body: {
      event?: string;
      data?: {
        id?: number | string;
        tx_ref?: string;
        reference?: string;
        status?: string;
        complete_message?: string;
        // Refund webhooks carry the refund record id; the linked transaction id
        // varies by event name (`flw_ref`, `transaction_id`, etc.). We compare
        // against our stored `flutterwaveRefundId` (= the refund record id).
        AccountId?: number;
        flw_ref?: string;
        transaction_id?: number | string;
      };
    },
  ): Promise<{ received: boolean }> {
    if (!this.provider.verifyWebhookSignature(signature)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }

    // Transfer webhook (withdrawal payouts) — must be handled BEFORE the refund branch
    // since both can have 'transfer.completed' event name.
    if (body?.event === 'transfer.completed' || body?.event === 'transfer.failed') {
      const ref = body.data?.reference as string;
      if (ref?.startsWith('wd-')) {
        // This is a withdrawal transfer
        if (body.event === 'transfer.completed' && body.data?.status === 'SUCCESSFUL') {
          await this.withdrawals.completeTransfer(ref);
        } else if (body.event === 'transfer.failed' || body.data?.status === 'FAILED') {
          const reason = (body.data as any)?.complete_message || 'Transfer failed';
          await this.withdrawals.failTransfer(ref, reason);
        }
        return { received: true };
      }
    }

    // Refund-completed branch. Flutterwave's event name has evolved between
    // schemas; accept both the v3 doc value and the legacy short form.
    if (
      body?.event === 'refund.completed' ||
      body?.event === 'CHARGE_REFUND_COMPLETED' ||
      body?.event === 'refund.processed'
    ) {
      const refundId =
        body.data?.id != null ? String(body.data.id) : body.data?.flw_ref ?? '';
      if (refundId) {
        try {
          await this.refunds.markExecutedByFlutterwaveRefundId(refundId);
        } catch (err) {
          this.logger.warn(
            `refund webhook: mark executed failed for ${refundId}: ${(err as Error).message}`,
          );
        }
      }
      return { received: true };
    }

    if (body?.event !== 'charge.completed') {
      this.logger.log(`Ignoring webhook event: ${body?.event}`);
      return { received: true };
    }

    const data = body.data ?? {};
    if (data.status !== 'successful') {
      this.logger.log(`Ignoring non-successful charge: ${data.status}`);
      return { received: true };
    }
    if (!data.id || !data.tx_ref) {
      this.logger.warn('Webhook payload missing id/tx_ref');
      return { received: true };
    }

    // Server-side verification — the single most important fraud control.
    const verified = await this.provider.verifyTransaction(data.id);
    if (verified.status !== 'successful' || verified.txRef !== data.tx_ref) {
      this.logger.warn(
        `Webhook verify mismatch tx_ref=${data.tx_ref} status=${verified.status}`,
      );
      return { received: true };
    }

    const txRef = verified.txRef;
    // Flutterwave's verify response carries the numeric transaction id at
    // `data.id` (verified live 2026-05-29 against developer.flutterwave.com/v3.0
    // /reference/verify-transaction). Pass it through so it lands on the
    // Payment row for use by the refund flow.
    const flwTxId = verified.transactionId ?? data.id;
    if (txRef.startsWith('setup-')) {
      await this.account.markSetupFeePaidByTxRef(txRef, flwTxId);
    } else if (txRef.startsWith('order-')) {
      const r = await this.payments.markOrderPaidByTxRef(txRef, flwTxId);
      if (r.firstTransition && r.orderId) {
        await this.orderPaid.enqueue({ orderId: r.orderId });
        this.logger.log(`order.paid enqueued for ${r.orderId}`);
      }
    } else {
      this.logger.warn(`Unrecognized txRef shape: ${txRef}`);
    }

    return { received: true };
  }
}
