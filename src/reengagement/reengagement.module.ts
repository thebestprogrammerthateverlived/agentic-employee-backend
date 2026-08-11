import { Module } from '@nestjs/common';

import { QueueModule } from '../queue';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { CustomerNotifyWorker } from './customer-notify.worker';

// Re-engagement customer-messaging side. Imports QueueModule (BULLMQ_CONNECTION)
// + WhatsappModule (sender + 24h-window service). The enqueue side lives in
// QueueModule (CustomerNotifyQueue) so order/scheduler callers stay cycle-free.
// Nothing imports ReengagementModule except AppModule, so it can't be in a cycle.
@Module({
  imports: [QueueModule, WhatsappModule],
  providers: [CustomerNotifyWorker],
})
export class ReengagementModule {}
