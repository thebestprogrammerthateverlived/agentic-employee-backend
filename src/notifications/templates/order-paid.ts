export interface OrderPaidPayload {
  customerName?: string | null;
  customerPhone?: string | null;
  amount: number | string;
  orderId: string;
  businessName?: string;
  ownerName?: string;
  itemsText?: string;
  deliveryAddress?: string | null;
  /**
   * Pre-built deep link to this order in the owner dashboard
   * (FRONTEND_URL + /orders/{orderId}). Built by the caller so the template
   * stays config-free. The order page is where the receipt PDF can be
   * downloaded / emailed to the customer.
   */
  dashboardUrl?: string;
}

function formatNaira(n: number | string): string {
  return `₦${Number(n).toLocaleString('en-NG')}`;
}

export const orderPaidTemplate = {
  email(p: OrderPaidPayload): { subject: string; body: string } {
    return {
      subject: `New paid order at ${p.businessName ?? 'your store'} — ${formatNaira(p.amount)}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `You have a new paid order — time to pack it:\n\n` +
        (p.itemsText ? `${p.itemsText}\n\n` : '') +
        `Total: ${formatNaira(p.amount)}\n` +
        `Customer: ${p.customerName ?? 'Unknown'} (${p.customerPhone ?? 'no phone'})\n` +
        `Delivery address: ${p.deliveryAddress ?? '— not provided —'}\n` +
        `Order ID: ${p.orderId}\n\n` +
        (p.dashboardUrl
          ? `View order: ${p.dashboardUrl}\n` +
            `Receipt: download or email it to the customer from that order page.\n\n`
          : `Receipt: download or email it to the customer from the order page in your dashboard.\n\n`) +
        `Funds settle to your bank account automatically via Flutterwave (you keep 95%).`,
    };
  },
  whatsapp(p: OrderPaidPayload): { body: string } {
    return {
      body:
        `New paid order — ${formatNaira(p.amount)}\n` +
        `Customer: ${p.customerName ?? 'Unknown'}\n` +
        `Order: ${p.orderId.slice(-6).toUpperCase()}`,
    };
  },
};
