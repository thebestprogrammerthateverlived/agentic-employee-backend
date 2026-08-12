import { Global, Module } from '@nestjs/common';

import { MerchantActionService } from './merchant-action.service';
import { MerchantController } from './merchant.controller';
import { MerchantIntegrationService } from './merchant-integration.service';

/**
 * Merchant backend integration — the "rulebook" layer.
 *
 * `@Global` for the same reason PaymentModule is: `AgentGraphService` needs
 * `MerchantActionService` to assemble a business's tools, and importing this
 * module from AgentModule would add another edge to the
 * AgentModule ↔ WhatsappModule ↔ QueueModule import cycle. Global keeps the
 * injection working without a `forwardRef` chain that would be fragile to
 * reorder.
 */
@Global()
@Module({
  controllers: [MerchantController],
  providers: [MerchantActionService, MerchantIntegrationService],
  exports: [MerchantActionService, MerchantIntegrationService],
})
export class MerchantModule {}
