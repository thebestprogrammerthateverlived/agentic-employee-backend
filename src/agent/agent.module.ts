import { Module, forwardRef } from '@nestjs/common';

import { BillingModule } from '../billing/billing.module';
import { ConversationsModule } from '../conversations/conversations.module';
import { InventoryModule } from '../inventory/inventory.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { AgentGraphService } from './agent-graph.service';
import { AgentOrchestratorService } from './agent-orchestrator.service';
import { StockAgentGraphService } from './stock-agent/stock-agent-graph.service';
import { StockAgentService } from './stock-agent/stock-agent.service';
import { PromptGuardrailsService } from './security/prompt-guardrails.service';
import { DocsIndexService } from './support-agent/docs-index.service';
import { FaqIndexService } from './support-agent/faq-index.service';
import { SupportAgentGraphService } from './support-agent/support-agent-graph.service';
import { SupportAgentService } from './support-agent/support-agent.service';

// AgentGraphService injects PaymentService for the payment tools. We do NOT
// import PaymentModule here on purpose — PaymentModule is @Global(), so its
// services are injectable without an import, and avoiding the import breaks
// the AgentModule → PaymentModule → QueueModule → AgentModule file-load cycle.
// (forwardRef alone wasn't enough: the top-level `import` statement still
// triggers Node's require cycle before NestJS gets a chance to resolve.)
//
// StockAgentService (P6 owner-facing control-number agent) lives in this
// module so it can reuse the same InventoryModule wiring (INVENTORY_SOURCE,
// InventoryService). It is exported so WhatsappModule.ControlRouterService
// can route verified-owner stock messages to it.
//
// SupportAgentService (P7 platform-support agent) is also here. It injects:
//   - InventorySource (via InventoryModule)              — managed/sheets count
//   - PaymentAccountService (from @Global PaymentModule) — status/setup-fee
//   - WhatsappStatusService (from WhatsappModule)        — live WA status
// The WhatsappModule import below uses forwardRef because WhatsappModule
// already forwardRefs QueueModule, and QueueModule imports AgentModule —
// AgentModule → WhatsappModule → QueueModule → AgentModule is a 3-way
// cycle that needs forwardRef on at least one edge of each loop.
@Module({
  imports: [
    InventoryModule,
    forwardRef(() => WhatsappModule),
    forwardRef(() => ConversationsModule),
    forwardRef(() => BillingModule),
  ],
  providers: [
    AgentGraphService,
    AgentOrchestratorService,
    PromptGuardrailsService,
    StockAgentGraphService,
    StockAgentService,
    FaqIndexService,
    DocsIndexService,
    SupportAgentGraphService,
    SupportAgentService,
  ],
  exports: [
    AgentOrchestratorService,
    StockAgentService,
    SupportAgentService,
  ],
})
export class AgentModule {}
