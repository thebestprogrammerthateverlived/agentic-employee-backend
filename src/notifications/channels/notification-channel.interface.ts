/**
 * Common contract for any concrete notification transport (email, WhatsApp,
 * potential future SMS or push). Keeps NotificationsService agnostic to the
 * actual delivery surface.
 */
export interface NotificationChannelAdapter {
  send(payload: ChannelSendPayload): Promise<ChannelSendResult>;
}

export interface ChannelSendPayload {
  businessId: string;
  // Resolved at fan-out time. The owner's email for EMAIL, owner phone for WA.
  to: string;
  subject?: string;
  body: string;
  // Pass-through structured data — the worker MAY use this for richer payloads
  // (e.g. WhatsApp interactive buttons) later. Templates always include a `body`
  // already; the channel just delivers it.
  extras?: Record<string, unknown>;
}

export interface ChannelSendResult {
  ok: boolean;
  providerMessageId?: string;
  error?: string;
}
