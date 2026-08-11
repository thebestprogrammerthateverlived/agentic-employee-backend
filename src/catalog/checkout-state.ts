// Pure helpers + shared types for the native-cart checkout flow. No DI / no I/O
// so BOTH the OrderCheckoutWorker (which starts a checkout from an `order`
// webhook) and the AgentOrchestrator (which handles the customer's follow-up
// reply — address / Confirm & pay / Keep shopping) can use them without a module
// dependency between agent/ and catalog/.

import type { AgentReplyCard } from '../agent/replies/agent-reply.types';
import type {
  OutboundMessage,
  OutboundText,
} from '../whatsapp/types/webhook-payload.types';

export const CHECKOUT_TTL_SECONDS = 1800; // 30 min to finish a checkout

// Instant reply the moment a cart arrives (ack-first). The confirmation card
// follows a few seconds later from the OrderCheckoutWorker.
export const ORDER_ACK_TEXT =
  "✅ Got your order! Give me a moment to put it together — I'll send your total and a secure payment link right away.";

export const CONFIRM_BUTTON_ID = 'checkout:confirm';
export const CANCEL_BUTTON_ID = 'checkout:cancel';
const CONFIRM_TITLE = 'Confirm & pay';
const CANCEL_TITLE = 'Keep shopping';

export interface PendingCheckoutItem {
  productId: string;
  name: string;
  quantity: number;
  unitPrice: number; // OUR price at build time (source of truth)
  imageUrl?: string;
}

export interface PendingCheckout {
  conversationId: string;
  items: PendingCheckoutItem[];
  subtotal: number;
  currency: string;
  stage: 'AWAITING_ADDRESS' | 'AWAITING_CONFIRM';
  deliveryAddress?: string;
  customerName?: string;
  createdAt: number;
}

export function pendingCheckoutKey(businessId: string, customerPhone: string): string {
  return `checkout:pending:${businessId}:${customerPhone}`;
}

/** ₦ for NGN, otherwise "<CODE> <amount>". Mirrors formatNaira used elsewhere. */
export function formatMoney(amount: number, currency: string): string {
  if (currency === 'NGN') return `₦${amount.toLocaleString('en-NG')}`;
  return `${currency} ${amount.toFixed(2)}`;
}

/** Human-readable order lines, e.g. "• 2× Nike Air — ₦90,000". */
export function orderSummaryLines(pending: PendingCheckout): string {
  return pending.items
    .map(
      (it) =>
        `• ${it.quantity}× ${it.name} — ${formatMoney(it.unitPrice * it.quantity, pending.currency)}`,
    )
    .join('\n');
}

/**
 * The confirmation card: order summary + Confirm & pay / Keep shopping buttons.
 *
 * Returns a channel-neutral AgentReply because it flows back through the
 * orchestrator, which no longer speaks Meta. Callers that send it directly
 * render it first (see CheckoutService).
 */
export function buildConfirmationCard(pending: PendingCheckout): AgentReplyCard {
  const total = formatMoney(pending.subtotal, pending.currency);
  const addr = pending.deliveryAddress ? `\n\n📍 Delivering to: ${pending.deliveryAddress}` : '';
  const body =
    `Here's your order 👇\n\n${orderSummaryLines(pending)}\n\n*Total: ${total}*${addr}` +
    `\n\nReady to pay?`;
  const single = pending.items.length === 1 ? pending.items[0] : undefined;
  return {
    type: 'card',
    // Header text for channels that can't show the photo; when there's exactly
    // one item its own image carries the card instead.
    title: single?.name ?? 'Your order',
    body,
    buttons: [
      { id: CONFIRM_BUTTON_ID, title: CONFIRM_TITLE },
      { id: CANCEL_BUTTON_ID, title: CANCEL_TITLE },
    ],
    ...(single?.imageUrl ? { imageUrl: single.imageUrl } : {}),
  };
}

/** Ask for a delivery address before we can build the payment link. */
export function buildAddressPrompt(pending: PendingCheckout): OutboundText {
  const total = formatMoney(pending.subtotal, pending.currency);
  return {
    type: 'text',
    body:
      `Here's your order 👇\n\n${orderSummaryLines(pending)}\n\n*Total: ${total}*\n\n` +
      `Where should we deliver it? Please reply with your full delivery address.`,
  };
}

/** Message sent once the order can't be matched to any live product. */
export function buildUnmatchedMessage(): OutboundText {
  return {
    type: 'text',
    body:
      "Sorry — I couldn't find those items in our current catalogue (they may have sold out or changed). " +
      'Tell me what you\'re after and I\'ll help you find it!',
  };
}

export type CheckoutReplyKind = 'confirm' | 'cancel' | 'other';

/**
 * Classify a customer's reply while a confirmation card is pending. Matches on
 * the button TITLE (taps arrive as the title text) or obvious typed intent.
 */
export function classifyCheckoutReply(text: string): CheckoutReplyKind {
  const t = text.trim().toLowerCase();
  if (!t) return 'other';
  if (t === CONFIRM_TITLE.toLowerCase() || /\b(confirm|pay now|pay|checkout)\b/.test(t)) {
    return 'confirm';
  }
  if (
    t === CANCEL_TITLE.toLowerCase() ||
    /\b(keep shopping|cancel|not yet|no thanks|add more)\b/.test(t)
  ) {
    return 'cancel';
  }
  return 'other';
}

// Re-export for callers that thread a list of messages.
export type { OutboundMessage };
