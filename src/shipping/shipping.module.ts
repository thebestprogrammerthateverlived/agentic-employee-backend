import { Global, Module, forwardRef } from '@nestjs/common';

import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { QueueModule } from '../queue/queue.module';
import { EasyshipProvider } from './providers/easyship.provider';
import { MockShippingProvider } from './providers/mock.provider';
import { TerminalProvider } from './providers/terminal.provider';
import { ShipmentDeliveredQueue } from './queues/shipment-delivered.queue';
import { ShipmentDeliveredWorker } from './queues/shipment-delivered.worker';
import { SHIPPING_PROVIDER } from './shipping-provider.interface';
import { ShippingProviderRouter } from './shipping-provider.router';
import { ShippingController } from './shipping.controller';
import { ShippingService } from './shipping.service';
import { ShippingWebhookController } from './shipping-webhook.controller';

/**
 * Shipping (P13). Binds the per-business country router to the
 * SHIPPING_PROVIDER token so future callers can inject the interface without
 * caring whether they get Terminal/Easyship/Mock under the hood.
 *
 * - ShippingService          → public facade (quote / book / track / webhook)
 * - ShippingController       → /shipping/* JWT-guarded dashboard endpoints
 * - ShippingWebhookController → /webhook/shipping/{terminal,easyship}
 * - ShippingProviderRouter   → routes by Business.country
 * - Terminal/Easyship/Mock   → concrete provider impls
 * - ShipmentDeliveredQueue/Worker → first-DELIVERED side-effect pipeline
 *
 * @Global — ShippingService is needed by the customer agent's shipping
 * tools, mirroring PaymentModule's @Global setup. AgentModule does NOT
 * import ShippingModule directly to avoid re-introducing module cycles.
 *
 * QueueModule is imported for BULLMQ_CONNECTION. WhatsappModule is forwardRef'd
 * because WhatsappModule already forwardRefs QueueModule which already
 * forwardRefs AgentModule (3-way cycle territory).
 */
@Global()
@Module({
  imports: [QueueModule, forwardRef(() => WhatsappModule)],
  controllers: [ShippingController, ShippingWebhookController],
  providers: [
    TerminalProvider,
    EasyshipProvider,
    MockShippingProvider,
    ShippingProviderRouter,
    ShippingService,
    ShipmentDeliveredQueue,
    ShipmentDeliveredWorker,
    { provide: SHIPPING_PROVIDER, useExisting: ShippingProviderRouter },
  ],
  exports: [
    ShippingService,
    ShippingProviderRouter,
    SHIPPING_PROVIDER,
  ],
})
export class ShippingModule {}
