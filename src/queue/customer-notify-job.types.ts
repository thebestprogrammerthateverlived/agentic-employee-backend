// Payload for the `customer.notify` queue — a free-form WhatsApp message to a
// customer (re-engagement: order-cancelled notice, in-window follow-up nudge).
export interface CustomerNotifyJobPayload {
  businessId: string;
  customerPhone: string; // E.164
  conversationId: string;
  text: string;
  // Free-form messages are only allowed inside the 24h customer-service window
  // (outside it Meta requires an approved template). When true (default) the
  // worker skips the send if the window is closed rather than failing.
  requireOpenWindow?: boolean;
  kind?: string; // for logs: 'cancel' | 'followup-nudge'
}
