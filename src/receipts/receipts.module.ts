import { Global, Module } from '@nestjs/common';

import { QueueModule } from '../queue/queue.module';
import { ReceiptsController } from './receipts.controller';
import { ReceiptsService } from './receipts.service';
import { ReceiptSendQueue } from './queue/receipt-send.queue';
import { ReceiptSendWorker } from './queue/receipt-send.worker';

/**
 * Receipts (PDF). Generates per-order receipt PDFs on demand from the dashboard
 * and (via the auto-email queue) on payment-confirmed orders.
 *
 * @Global so PaymentService / order-paid worker can enqueue receipt jobs
 * without re-importing ReceiptsModule. Imports QueueModule for the shared
 * BullMQ Redis connection.
 */
@Global()
@Module({
  imports: [QueueModule],
  controllers: [ReceiptsController],
  providers: [ReceiptsService, ReceiptSendQueue, ReceiptSendWorker],
  exports: [ReceiptsService, ReceiptSendQueue],
})
export class ReceiptsModule {}
