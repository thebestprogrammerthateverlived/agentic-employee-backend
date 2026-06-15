import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

import { WhatsappSenderService } from '../../whatsapp/whatsapp-sender.service';
import type {
  ChannelSendPayload,
  ChannelSendResult,
  NotificationChannelAdapter,
} from './notification-channel.interface';

@Injectable()
export class WhatsappChannel implements NotificationChannelAdapter {
  private readonly logger = new Logger(WhatsappChannel.name);

  constructor(private readonly sender: WhatsappSenderService) {}

  async send(payload: ChannelSendPayload): Promise<ChannelSendResult> {
    // Owner alerts always go out from the platform control number, NOT the
    // tenant's customer-facing number — sellers shouldn't get internal alerts
    // mixed in with their customers' chats.
    try {
      const ctx = this.sender.getControlContext();
      const result = await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        payload.to,
        {
          type: 'text',
          body: payload.body,
        },
        { ctx, useControl: true },
      );
      if ('queued' in result && result.queued) {
        return { ok: true, providerMessageId: 'queued-retry' };
      }
      return {
        ok: true,
        providerMessageId: 'messageId' in result ? result.messageId : undefined,
      };
    } catch (err) {
      // Control number not configured (dev), tenant cap hit, etc. — don't crash
      // the caller, just record the failure on the Notification row.
      if (err instanceof ServiceUnavailableException) {
        this.logger.warn(
          `WhatsApp channel skipped (control number not configured): ${err.message}`,
        );
        return { ok: false, error: 'control-number-not-configured' };
      }
      this.logger.warn(
        `WhatsApp channel send failed for ${payload.to}: ${(err as Error).message}`,
      );
      return { ok: false, error: (err as Error).message };
    }
  }
}
