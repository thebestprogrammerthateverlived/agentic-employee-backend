import { Module, forwardRef } from '@nestjs/common';

import { AgentModule } from '../agent/agent.module';
import { ConversationsModule } from '../conversations/conversations.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { BullMQConnectionProvider } from './bullmq-connection.provider';
import { BULLMQ_CONNECTION } from './constants';
import { ConversationResumePingQueue } from './conversation-resume-ping.queue';
import { ConversationResumePingWorker } from './conversation-resume-ping.worker';
import { InboundMessageQueue } from './inbound-message.queue';
import { InboundMessageWorker } from './inbound-message.worker';
import { CustomerNotifyQueue } from './customer-notify.queue';
import { OrderCheckoutQueue } from './order-checkout.queue';
import { OrderPaidQueue } from './order-paid.queue';
import { OrderPaidWorker } from './order-paid.worker';
import { WhatsappSendRetryQueue } from './whatsapp-send-retry.queue';
import { WhatsappSendRetryWorker } from './whatsapp-send-retry.worker';

// AgentModule now imports WhatsappModule (forwardRef) so SupportAgentGraphService
// can inject WhatsappStatusService. That introduces a new cycle:
//   QueueModule → AgentModule → WhatsappModule → QueueModule
// To break it, QueueModule's AgentModule import also becomes a forwardRef.
//
// ConversationsModule (forwardRef) — its TakeoverService is what the
// ConversationResumePingWorker delegates to. Pair of forwardRefs (here +
// constructor @Inject(forwardRef) in the worker) breaks the cycle:
//   QueueModule → ConversationsModule → QueueModule.
@Module({
  imports: [
    forwardRef(() => WhatsappModule),
    forwardRef(() => AgentModule),
    forwardRef(() => ConversationsModule),
  ],
  providers: [
    BullMQConnectionProvider,
    InboundMessageQueue,
    InboundMessageWorker,
    OrderPaidQueue,
    OrderPaidWorker,
    OrderCheckoutQueue,
    CustomerNotifyQueue,
    WhatsappSendRetryQueue,
    WhatsappSendRetryWorker,
    ConversationResumePingQueue,
    ConversationResumePingWorker,
  ],
  exports: [
    // Re-export the shared Redis connection token so feature modules with
    // their own queues (ReceiptsModule, ShippingModule, RefundsModule, etc.)
    // can `@Inject(BULLMQ_CONNECTION)` after just importing QueueModule —
    // without this export the providers list keeps the token module-private.
    BULLMQ_CONNECTION,
    InboundMessageQueue,
    OrderPaidQueue,
    OrderCheckoutQueue,
    CustomerNotifyQueue,
    WhatsappSendRetryQueue,
    ConversationResumePingQueue,
  ],
})
export class QueueModule {}
