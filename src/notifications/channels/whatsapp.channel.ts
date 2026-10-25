import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

import { WhatsappSenderService } from '../../whatsapp/whatsapp-sender.service';
import { WhatsappPolicyBlockedException } from '../../whatsapp/whatsapp-recipient-policy.types';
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
    let controlContextResolved = false;
    try {
      const ctx = this.sender.getControlContext();
      controlContextResolved = true;
      const result = await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        payload.to,
        {
          type: 'text',
          body: payload.body,
        },
        // Owner alerts need notification context for email fallback. Do not
        // detach them into a generic retry that can later lose that context.
        { ctx, useControl: true, purpose: 'proactive', skipRetryEnqueue: true },
      );
      if ('queued' in result && result.queued) {
        return { ok: false, error: 'unexpected-queued-send' };
      }
      return {
        ok: true,
        providerMessageId: 'messageId' in result ? result.messageId : undefined,
      };
    } catch (err) {
      if (err instanceof WhatsappPolicyBlockedException) {
        return { ok: false, error: `whatsapp-policy:${err.reason}` };
      }
      // Control number not configured (dev), tenant cap hit, etc. — don't crash
      // the caller, just record the failure on the Notification row.
      if (err instanceof ServiceUnavailableException) {
        this.logger.warn(
          `WhatsApp channel unavailable (${controlContextResolved ? 'send' : 'configuration'}): ${err.message}`,
        );
        return {
          ok: false,
          error: controlContextResolved ? 'whatsapp-service-unavailable' : 'control-number-not-configured',
        };
      }
      this.logger.warn(
        `WhatsApp channel send failed for ${payload.to}: ${(err as Error).message}`,
      );
      return { ok: false, error: (err as Error).message };
    }
  }
}
