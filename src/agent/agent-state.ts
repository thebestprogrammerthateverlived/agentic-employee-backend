export interface CartItem {
  productId: string;
  productName: string;
  unitPrice: number;
  quantity: number;
}

import type { ConversationChannel } from '../generated/prisma/enums';

export interface AgentState {
  businessId: string;
  /** Surface this turn arrived on. Drives state keying and reply rendering. */
  channel: ConversationChannel;
  /**
   * Channel-neutral customer identity — the phone for WHATSAPP, a signed
   * visitor/user id for WEB. Use this for anything identity-shaped (state keys,
   * rate limiting, abuse counters) so it keeps working on non-phone channels.
   */
  customerRef: string;
  /**
   * WhatsApp-only. Still required today because every live channel is WhatsApp
   * and the payment/order/refund tools need a real phone number.
   *
   * When the web widget lands (phase 2) this becomes optional, and making it
   * optional is deliberately left until then: flipping it to `string | undefined`
   * makes the compiler enumerate every tool that assumed a phone exists, which is
   * exactly the review we want at that point rather than now.
   */
  customerPhone: string;
  customerName?: string;
  conversationId: string;
  messages: { role: 'user' | 'assistant' | 'system' | 'tool'; content: string }[];
  currentMessage: string;
  messageType: string;
  businessName: string;
  aiTone: string;
  aiGreeting?: string;
  faq?: Record<string, string>;
  customInstructions?: string;
  /** Per-number language pin. "auto" = mirror customer's language; anything else
   *  (e.g. "es", "fr") pins the agent's reply language. */
  language: string;
  productCategories: string[];
  intent?: 'browse' | 'purchase' | 'payment_query' | 'general' | 'escalate';
  cartItems: CartItem[];
  deliveryAddress?: string;
  orderId?: string;
  paymentStatus?: string;
  responseText: string;
  responseType: 'text' | 'buttons' | 'list' | 'cta_url';
  awaitingInput: 'address' | 'confirmation' | 'quantity' | null;
  turnCount: number;
  shouldEscalate: boolean;
}

export function createInitialState(
  partial: Pick<AgentState, 'businessId' | 'channel' | 'customerRef' | 'customerPhone' | 'conversationId' | 'currentMessage' | 'messageType' | 'businessName' | 'aiTone'> &
    Partial<AgentState>,
): AgentState {
  return {
    messages: [],
    productCategories: [],
    cartItems: [],
    responseText: '',
    responseType: 'text',
    awaitingInput: null,
    turnCount: 0,
    shouldEscalate: false,
    language: 'auto',
    ...partial,
  };
}
