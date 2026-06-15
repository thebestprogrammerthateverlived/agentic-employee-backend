import { Module, forwardRef } from '@nestjs/common';

import { AgentModule } from '../agent/agent.module';
import { QueueModule } from '../queue/queue.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';
import { TakeoverService } from './takeover.service';

/**
 * Dashboard read-side for conversations + their messages plus the owner-
 * takeover state machine. PrismaService comes from @Global CommonModule;
 * NotificationsService is @Global too.
 *
 * - AgentModule (forwardRef) — TakeoverService calls AgentOrchestratorService on
 *   resume to replay the latest queued customer message.
 * - QueueModule (forwardRef) — TakeoverService schedules delayed resume-ping
 *   jobs; the worker (in QueueModule) reads back into TakeoverService.
 * - WhatsappModule (forwardRef) — TakeoverService.ownerManualReply sends through
 *   the rate-limited sender.
 */
@Module({
  imports: [
    forwardRef(() => AgentModule),
    forwardRef(() => QueueModule),
    forwardRef(() => WhatsappModule),
  ],
  controllers: [ConversationsController],
  providers: [ConversationsService, TakeoverService],
  exports: [ConversationsService, TakeoverService],
})
export class ConversationsModule {}
