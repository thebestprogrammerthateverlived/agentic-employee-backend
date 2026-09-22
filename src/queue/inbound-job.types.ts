export interface InboundJobPayload {
  surface: 'tenant' | 'control';

  // Tenant surface
  businessId?: string;
  customerPhone?: string;
  conversationId?: string;
  phoneNumberId?: string;
  /** Per-number config overrides (Stage 4). Serialized through BullMQ so the
   *  worker can pass them straight to the orchestrator without a DB round-trip. */
  phoneConfig?: {
    language: string;
    greeting: string | null;
    tone: string | null;
    customInstructions: string | null;
  };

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

  // Native cart checkout (order webhook). Carried on the IMMEDIATE (never
  // debounced) job so the worker can drive checkout ack-first. Present only when
  // messageType === 'order'. product_retailer_id maps to Product.metaRetailerId.
  order?: {
    catalogId: string;
    note?: string;
    items: {
      productRetailerId: string;
      quantity: number;
      itemPrice: number;
      currency: string;
    }[];
  };
}
