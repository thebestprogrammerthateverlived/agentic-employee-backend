export interface InboundJobPayload {
  surface: 'tenant' | 'control';

  // Tenant surface
  businessId?: string;
  customerPhone?: string;
  conversationId?: string;

  // Control surface (P4)
  ownerPhone?: string;

  // Message reference (already persisted in DB)
  messageId: string;
  whatsappMessageId: string;
  messageType: string;
  content: string;

  // Improvement #5 — set on debounced tenant jobs. When true the worker reads
  // the coalesced text from the Redis buffer (drainBuffer) instead of `content`.
  debounced?: boolean;
}
