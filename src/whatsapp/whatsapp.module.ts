import { Module, forwardRef } from '@nestjs/common';

import { AgentModule } from '../agent/agent.module';
import { AuthModule } from '../auth/auth.module';
import { ConversationsModule } from '../conversations/conversations.module';
import { QueueModule } from '../queue';
import { ControlRouterService } from './control-router.service';
import { ConversationalComponentsService } from './conversational-components.service';
import { ConversationWindowService } from './conversation-window.service';
import { EmbeddedSignupController } from './embedded-signup.controller';
import { OnboardingService } from './onboarding.service';
import { OutboundNotificationService } from './outbound-notification.service';
import { MetaGraphService } from './meta-graph.service';
import { TemplatesController } from './templates/templates.controller';
import { TemplatesService } from './templates/templates.service';
import { TenantResolverService } from './tenant-resolver.service';
import { WebhookEventsService } from './webhook-events.service';
import { WebhookHealthController } from './webhook-health.controller';
import { WebhookHealthService } from './webhook-health.service';
import { WhatsappWebhookController } from './webhook.controller';
import { WhatsappSenderService } from './whatsapp-sender.service';
import { WhatsappSignatureGuard } from './whatsapp-signature.guard';
import { WhatsappStatusController } from './whatsapp-status.controller';
import { WhatsappStatusService } from './whatsapp-status.service';

@Module({
  // AuthModule exposes JwtStrategy used by the JwtAuthGuard on the dashboard
  // endpoints (status / disconnect / embedded-signup exchange / templates /
  // webhook-health).
  //
  // AgentModule is imported so ControlRouterService can inject StockAgentService
  // (P6 owner-facing stock agent on the platform control number). No cycle:
  // AgentModule doesn't import WhatsappModule.
  imports: [
    AuthModule,
    forwardRef(() => QueueModule),
    AgentModule,
    forwardRef(() => ConversationsModule),
  ],
  controllers: [
    WhatsappWebhookController,
    EmbeddedSignupController,
    WhatsappStatusController,
    TemplatesController,
    WebhookHealthController,
  ],
  providers: [
    TenantResolverService,
    WhatsappSenderService,
    WhatsappSignatureGuard,
    ControlRouterService,
    MetaGraphService,
    WhatsappStatusService,
    WebhookEventsService,
    TemplatesService,
    WebhookHealthService,
    ConversationWindowService,
    OutboundNotificationService,
    ConversationalComponentsService,
    OnboardingService,
  ],
  // Other modules can reuse the Meta wrapper / templates service / events
  // recorder without re-importing the controllers.
  exports: [
    TenantResolverService,
    WhatsappSenderService,
    ControlRouterService,
    MetaGraphService,
    WhatsappStatusService,
    WebhookEventsService,
    TemplatesService,
    ConversationWindowService,
    OutboundNotificationService,
  ],
})
export class WhatsappModule {}
