import { Global, Module, forwardRef } from '@nestjs/common';

import { BillingModule } from '../billing/billing.module';
import { QueueModule } from '../queue/queue.module';
import { FlutterwaveProvider } from './flutterwave.provider';
import { PAYMENT_PROVIDER } from './interfaces/payment-provider.interface';
import { PaymentAccountService } from './payment-account.service';
import { PaymentController } from './payment.controller';
import { PaymentService } from './payment.service';
import { PaymentWebhookController } from './payment-webhook.controller';

/**
 * Payments (P9). Binds the concrete Flutterwave provider to the
 * provider-agnostic PAYMENT_PROVIDER token so a Phase-2 Stripe provider can be
 * swapped in by country without touching the services.
 *
 * - PaymentAccountService → seller subaccount + setup-fee activation gate.
 * - PaymentService        → order/checkout flow + atomic paid transition.
 * - PaymentController     → dashboard endpoints (/payments/*).
 * - PaymentWebhookController → /webhook/payments/flutterwave (no auth).
 *
 * Imports QueueModule for the OrderPaidQueue (webhook publishes there on the
 * first PAID transition; OrderPaidWorker handles customer + owner notifications).
 *
 * @Global — PaymentService is needed by the agent's payment tools, but having
 * AgentModule import PaymentModule re-introduces a file-load cycle (AgentModule
 * → PaymentModule → QueueModule → AgentModule). Marking PaymentModule global
 * means AgentGraphService can inject PaymentService without AgentModule
 * importing PaymentModule at all, breaking the require chain cleanly.
 *
 * PrismaService/EmailService come from the @Global CommonModule; ConfigModule
 * is global too.
 */
@Global()
@Module({
  imports: [QueueModule, forwardRef(() => BillingModule)],
  controllers: [PaymentController, PaymentWebhookController],
  providers: [
    PaymentAccountService,
    PaymentService,
    FlutterwaveProvider,
    { provide: PAYMENT_PROVIDER, useExisting: FlutterwaveProvider },
  ],
  exports: [PaymentAccountService, PaymentService, PAYMENT_PROVIDER],
})
export class PaymentModule {}
