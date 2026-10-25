import { Injectable } from '@nestjs/common';

import { WhatsappRecipientPolicyService } from './whatsapp-recipient-policy.service';
import { hasOpenWhatsappWindow } from './whatsapp-recipient-policy.types';

/** Durable customer-service window, scoped to actual sender and recipient. */
@Injectable()
export class ConversationWindowService {
  constructor(private readonly policy: WhatsappRecipientPolicyService) {}

  async markOpen(
    phoneNumberId: string,
    customerPhone: string,
    receivedAt = new Date(),
  ): Promise<void> {
    await this.policy.recordInbound(phoneNumberId, customerPhone, receivedAt);
  }

  async isOpen(phoneNumberId: string, customerPhone: string): Promise<boolean> {
    return hasOpenWhatsappWindow(await this.policy.getState(phoneNumberId, customerPhone));
  }
}
