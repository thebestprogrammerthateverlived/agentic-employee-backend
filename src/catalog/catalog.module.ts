import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { QueueModule } from '../queue';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { CatalogController } from './catalog.controller';
import { CatalogSchedulerService } from './catalog-scheduler.service';
import { CatalogSyncService } from './catalog-sync.service';
import { CheckoutService } from './checkout.service';
import { OrderCheckoutWorker } from './queue/order-checkout.worker';

// Native WhatsApp cart / Commerce-catalog subsystem (Track B — gated on Meta
// verification; per-seller flag Business.catalogEnabled). Imports:
//   - QueueModule    → BULLMQ_CONNECTION for the OrderCheckoutWorker (the enqueue
//                      side, OrderCheckoutQueue, lives in QueueModule so the
//                      inbound worker enqueues without a circular dependency).
//   - WhatsappModule → MetaGraphService (catalog Graph calls) + WhatsappSenderService.
// PaymentService/NotificationsService are @Global (injected without import).
// Nothing imports CatalogModule except AppModule, so it can't be in a cycle.
@Module({
  imports: [AuthModule, QueueModule, WhatsappModule],
  controllers: [CatalogController],
  providers: [
    CatalogSyncService,
    CheckoutService,
    OrderCheckoutWorker,
    CatalogSchedulerService,
  ],
  exports: [CatalogSyncService],
})
export class CatalogModule {}
