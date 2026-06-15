import { Global, Module, forwardRef } from '@nestjs/common';

import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { EmailChannel } from './channels/email.channel';
import { WhatsappChannel } from './channels/whatsapp.channel';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

/**
 * Centralised owner-notification fan-out. Marked @Global so feature services
 * (inventory, payment, shipping, agents) can inject NotificationsService
 * without re-importing the module — keeps the dependency graph flat and avoids
 * new module-cycles around WhatsappModule.
 *
 * WhatsappModule is imported via forwardRef because WhatsappChannel calls into
 * WhatsappSenderService.sendMessageRateLimited and WhatsappModule already
 * forwardRefs QueueModule (potential cycle with the retry queue / worker).
 */
@Global()
@Module({
  imports: [forwardRef(() => WhatsappModule)],
  controllers: [NotificationsController],
  providers: [NotificationsService, EmailChannel, WhatsappChannel],
  exports: [NotificationsService],
})
export class NotificationsModule {}
