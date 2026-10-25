import { HttpException, HttpStatus } from '@nestjs/common';

import type { OutboundMessage } from './types/webhook-payload.types';

export type WhatsappSendPurpose = 'reply' | 'proactive';
export type WhatsappPolicyBlockedReason = 'opted_out' | 'window_closed' | 'opt_in_required';

export interface WhatsappRecipientState {
  phoneNumberId: string;
  recipientPhone: string;
  lastInboundAt: Date | null;
  optedOutAt: Date | null;
  optedInAt: Date | null;
  subscriptionChangedAt: Date | null;
}

export interface WhatsappSendPolicyContext {
  phoneNumberId: string;
  to: string;
  messageType: OutboundMessage['type'];
  purpose?: WhatsappSendPurpose;
  requireOptIn?: boolean;
}

export class WhatsappPolicyBlockedException extends HttpException {
  constructor(readonly reason: WhatsappPolicyBlockedReason) {
    super({ message: 'WhatsApp recipient policy blocked this send', reason }, HttpStatus.FORBIDDEN);
  }
}

export function hasOpenWhatsappWindow(
  state: Pick<WhatsappRecipientState, 'lastInboundAt'> | null,
  now = Date.now(),
): boolean {
  if (!state?.lastInboundAt) return false;
  const age = now - state.lastInboundAt.getTime();
  return age >= 0 && age < 24 * 60 * 60 * 1_000;
}
