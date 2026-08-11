// Payload for the `order.checkout` queue — a native-cart checkout to drive.
// Shape matches CheckoutService.OrderCheckoutInput (passed straight through).
export interface OrderCheckoutJobPayload {
  businessId: string;
  customerPhone: string; // E.164
  conversationId: string;
  order: {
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
