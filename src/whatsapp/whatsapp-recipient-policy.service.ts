import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import { toE164 } from './phone.util';
import {
  hasOpenWhatsappWindow,
  WhatsappPolicyBlockedException,
  type WhatsappRecipientState,
  type WhatsappSendPolicyContext,
} from './whatsapp-recipient-policy.types';

@Injectable()
export class WhatsappRecipientPolicyService {
  constructor(private readonly prisma: PrismaService) {}

  async getState(phoneNumberId: string, recipientPhone: string): Promise<WhatsappRecipientState | null> {
    const identity = this.identity(phoneNumberId, recipientPhone);
    return this.withStore(() => this.prisma.whatsappRecipientState.findUnique({
      where: { phoneNumberId_recipientPhone: identity },
    }));
  }

  /** Uses the signed webhook's event timestamp, never worker processing time. */
  async recordInbound(phoneNumberId: string, recipientPhone: string, receivedAt: Date): Promise<void> {
    const identity = this.identity(phoneNumberId, recipientPhone);
    const eventTime = this.eventTime(receivedAt);
    await this.withStore(async () => {
      await this.ensureState(identity);
      // Conditional UPDATE keeps the newest actual event under concurrent delivery.
      await this.prisma.whatsappRecipientState.updateMany({
        where: {
          ...identity,
          OR: [{ lastInboundAt: null }, { lastInboundAt: { lt: eventTime } }],
        },
        data: { lastInboundAt: eventTime },
      });
    });
  }

  /** Only an explicit subscription command or a recorded off-platform request calls this. */
  async setSubscription(
    phoneNumberId: string,
    recipientPhone: string,
    subscribed: boolean,
    receivedAt: Date,
  ): Promise<void> {
    const identity = this.identity(phoneNumberId, recipientPhone);
    const eventTime = this.eventTime(receivedAt);
    await this.withStore(async () => {
      await this.ensureState(identity);
      await this.prisma.whatsappRecipientState.updateMany({
        where: {
          ...identity,
          OR: [
            { subscriptionChangedAt: null },
            { subscriptionChangedAt: { lt: eventTime } },
            // At equal timestamps STOP wins, in either delivery order.
            ...(!subscribed ? [{ subscriptionChangedAt: eventTime }] : []),
          ],
        },
        data: {
          subscriptionChangedAt: eventTime,
          optedInAt: subscribed ? eventTime : null,
          optedOutAt: subscribed ? null : eventTime,
        },
      });
    });
  }

  async assertCanSend(context: WhatsappSendPolicyContext): Promise<void> {
    const state = await this.getState(context.phoneNumberId, context.to);
    if (state?.optedOutAt) throw new WhatsappPolicyBlockedException('opted_out');
    if (
      (context.messageType === 'template' || context.purpose === 'proactive' || context.requireOptIn) &&
      !state?.optedInAt
    ) {
      throw new WhatsappPolicyBlockedException('opt_in_required');
    }
    if (context.messageType !== 'template' && !hasOpenWhatsappWindow(state)) {
      throw new WhatsappPolicyBlockedException('window_closed');
    }
  }

  private identity(phoneNumberId: string, recipientPhone: string) {
    if (!phoneNumberId?.trim()) throw new BadRequestException('WhatsApp sender phoneNumberId is required');
    return { phoneNumberId, recipientPhone: toE164(recipientPhone) };
  }

  private eventTime(receivedAt: Date): Date {
    const timestamp = receivedAt?.getTime();
    const now = Date.now();
    // Preserve the authenticated event time for ordering. Clamping to receipt
    // time would let a replayed START defeat STOP at the same signed timestamp.
    // Future-dated states do not open a window (hasOpenWhatsappWindow fails closed).
    if (!Number.isFinite(timestamp) || timestamp > now + 60_000 || timestamp < 0) {
      throw new BadRequestException('Invalid WhatsApp inbound event timestamp');
    }
    return new Date(timestamp);
  }

  private async ensureState(identity: { phoneNumberId: string; recipientPhone: string }): Promise<void> {
    await this.prisma.whatsappRecipientState.upsert({
      where: { phoneNumberId_recipientPhone: identity },
      create: identity,
      update: {},
    });
  }

  private async withStore<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      // Never fall back to a Redis marker, historical preferences, or assumed consent.
      throw new ServiceUnavailableException('WhatsApp recipient policy store unavailable');
    }
  }
}
