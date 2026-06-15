/** order.paid: published by the Flutterwave webhook once an order transitions
 *  from PENDING to PAID for the first time. Consumed by OrderPaidWorker, which
 *  sends the customer's WhatsApp confirmation + the owner's email notification.
 */
export interface OrderPaidJobPayload {
  orderId: string;
}
