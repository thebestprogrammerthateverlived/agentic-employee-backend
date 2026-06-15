import { Global, Module, forwardRef } from '@nestjs/common';

import { QueueModule } from '../queue/queue.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { RefundExecuteQueue } from './queue/refund-execute.queue';
import { RefundExecuteWorker } from './queue/refund-execute.worker';
import { RefundsController } from './refunds.controller';
import { RefundsService } from './refunds.service';

/**
 * Refunds (P11). @Global so the AGENT and PaymentWebhookController can inject
 * RefundsService without re-importing the module — keeps the cycle graph flat.
 *
 * WhatsappModule (forwardRef) — RefundsService notifies the customer on
 * approve/reject/execute via the rate-limited WhatsApp sender.
 *
 * QueueModule (forwardRef) — pulls in the shared BULLMQ_CONNECTION provider
 * the RefundExecuteQueue + Worker live on.
 *
 * NotificationsService comes from @Global NotificationsModule.
 * PaymentProvider (PAYMENT_PROVIDER token) comes from @Global PaymentModule.
 */
@Global()
@Module({
  imports: [forwardRef(() => WhatsappModule), forwardRef(() => QueueModule)],
  controllers: [RefundsController],
  providers: [RefundsService, RefundExecuteQueue, RefundExecuteWorker],
  exports: [RefundsService, RefundExecuteQueue],
})
export class RefundsModule {}
