export const BULLMQ_CONNECTION = Symbol('BULLMQ_CONNECTION');
export const INBOUND_QUEUE_NAME = 'whatsapp.inbound';
export const ORDER_PAID_QUEUE_NAME = 'order.paid';
export const CONVERSATION_RESUME_PING_QUEUE_NAME = 'conversation.resume.ping';
export const REFUND_EXECUTE_QUEUE_NAME = 'refund.execute';
// Native-cart checkout: an inbound `order` (cart) webhook is acked instantly then
// enqueued here (delayed) so the OrderCheckoutWorker can JIT-pull the catalog,
// price the order, and send a confirmation card past the 6s pair cooldown.
export const ORDER_CHECKOUT_QUEUE_NAME = 'order.checkout';
// Re-engagement: send a free-form message to a CUSTOMER (cancel notice, in-window
// nudge). The worker gates on the 24h window (free-form is window-only per Meta).
export const CUSTOMER_NOTIFY_QUEUE_NAME = 'customer.notify';
export const BILLING_WITHDRAWAL_QUEUE_NAME = 'billing.withdrawal';
export const BILLING_DUNNING_QUEUE_NAME = 'billing.dunning';
