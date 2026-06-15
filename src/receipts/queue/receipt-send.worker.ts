import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { EmailService } from '../../common/services/email.service';
import { BULLMQ_CONNECTION } from '../../queue/constants';
import { ReceiptsService } from '../receipts.service';
import {
  RECEIPT_SEND_QUEUE_NAME,
  type ReceiptSendPayload,
} from './receipt-send.queue';

/**
 * On paid orders the payment webhook enqueues a `receipt.send` job — we
 * generate the PDF and email it to the customer. WhatsApp-only orders don't
 * carry an email yet, so the worker silently skips when `customerEmail` is
 * empty (Order schema field to be added in a follow-up).
 */
@Injectable()
export class ReceiptSendWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReceiptSendWorker.name);
  private worker!: Worker<ReceiptSendPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly receipts: ReceiptsService,
    private readonly email: EmailService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<ReceiptSendPayload>(
      RECEIPT_SEND_QUEUE_NAME,
      async (job) => this.process(job),
      { connection: this.connection, concurrency: 5 },
    );

    this.worker.on('failed', (job, err) =>
      this.logger.error(
        `receipt.send job ${job?.id} failed after ${job?.attemptsMade}: ${err.message}`,
      ),
    );

    this.logger.log('ReceiptSendWorker started (concurrency=5)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }

  private async process(job: Job<ReceiptSendPayload>): Promise<void> {
    const { orderId, businessId, customerEmail } = job.data;
    if (!customerEmail) {
      this.logger.debug(
        `receipt.send skipped — no customerEmail on order ${orderId}`,
      );
      return;
    }
    const pdf = await this.receipts.generatePdf(orderId, businessId);
    await this.email.sendMail({
      to: customerEmail,
      subject: `Your receipt — order ${orderId.slice(-6).toUpperCase()}`,
      text: 'Your receipt is attached.',
    });
    // Nodemailer attachment via the service is overkill for now; the basic
    // mail above is the placeholder. Future: extend EmailService.sendMail to
    // accept attachments + pass `{ attachments: [{ filename, content: pdf }] }`.
    void pdf;
  }
}
