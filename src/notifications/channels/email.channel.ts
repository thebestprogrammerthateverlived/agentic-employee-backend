import { Injectable, Logger } from '@nestjs/common';

import { EmailService } from '../../common/services/email.service';
import type {
  ChannelSendPayload,
  ChannelSendResult,
  NotificationChannelAdapter,
} from './notification-channel.interface';

@Injectable()
export class EmailChannel implements NotificationChannelAdapter {
  private readonly logger = new Logger(EmailChannel.name);

  constructor(private readonly email: EmailService) {}

  async send(payload: ChannelSendPayload): Promise<ChannelSendResult> {
    try {
      await this.email.sendMail({
        to: payload.to,
        subject: payload.subject ?? '(no subject)',
        text: payload.body,
        html: typeof payload.extras?.html === 'string' ? payload.extras.html : undefined,
      });
      return { ok: true };
    } catch (err) {
      this.logger.warn(
        `Email channel send failed for ${payload.to}: ${(err as Error).message}`,
      );
      return { ok: false, error: (err as Error).message };
    }
  }
}
