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

// Shipping handoff: the seller arranges delivery themselves, so the paid-order
// notification is their fulfilment packet — it must carry a clear SHIP TO block
// (items + customer contact + delivery address), and flag loudly when there's
// no address so they know to follow up before sending anything.
function orderShort(orderId: string): string {
  return orderId.slice(-6).toUpperCase();
}

export const orderPaidTemplate = {
  email(p: OrderPaidPayload): { subject: string; body: string } {
    const address = p.deliveryAddress?.trim();
    const shipTo = address
      ? `Address: ${address}`
      : `Address: ⚠️ NOT PROVIDED — contact the customer to arrange delivery.`;
    return {
      subject: `🚚 New paid order to fulfil at ${p.businessName ?? 'your store'} — ${formatNaira(p.amount)}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `You've got a new paid order — here's everything you need to send it out:\n\n` +
        `ITEMS\n` +
        (p.itemsText ? `${p.itemsText}\n` : '- (no items on record)\n') +
        `Total paid: ${formatNaira(p.amount)}\n\n` +
        `SHIP TO\n` +
        `Customer: ${p.customerName ?? 'Unknown'} (${p.customerPhone ?? 'no phone'})\n` +
        `${shipTo}\n\n` +
        `Order ID: ${p.orderId}\n` +
        (p.dashboardUrl
          ? `View order / receipt: ${p.dashboardUrl}\n\n`
          : `Download or email the receipt from the order page in your dashboard.\n\n`) +
        `Funds settle to your bank account automatically via Flutterwave (you keep 95%).`,
    };
  },
  whatsapp(p: OrderPaidPayload): { body: string } {
    const address = p.deliveryAddress?.trim();
    const shipLine = address
      ? `📍 Deliver to: ${address}`
      : `⚠️ No delivery address on file — contact the customer to arrange delivery.`;
    return {
      body:
        `🚚 New paid order to fulfil — ${formatNaira(p.amount)}\n\n` +
        (p.itemsText ? `${p.itemsText}\n\n` : '') +
        `Customer: ${p.customerName ?? 'Unknown'} (${p.customerPhone ?? 'no phone'})\n` +
        `${shipLine}\n\n` +
        `Order #${orderShort(p.orderId)} — money settles to your bank automatically (you keep 95%).`,
    };
  },
};
