export interface OrderFollowupPayload {
  customerName?: string | null;
  customerPhone?: string | null;
  amount: number | string;
  orderId: string;
  itemsText?: string;
  hoursPending?: number;
  businessName?: string;
  ownerName?: string;
  dashboardUrl?: string;
}

function formatNaira(n: number | string): string {
  return `₦${Number(n).toLocaleString('en-NG')}`;
}

function orderShort(orderId: string): string {
  return orderId.slice(-6).toUpperCase();
}

// Re-engagement: a customer confirmed an order but hasn't paid. Nudge the OWNER
// to follow up personally — a call/WhatsApp converts far better than another bot
// message (and it dodges WhatsApp's marketing-template rules, since this goes to
// the business, not the customer).
export const orderFollowupTemplate = {
  email(p: OrderFollowupPayload): { subject: string; body: string } {
    const ago = p.hoursPending ? `about ${p.hoursPending}h ago` : 'a little while ago';
    return {
      subject: `📞 Unfinished order — follow up with ${p.customerName ?? 'a customer'} (${formatNaira(p.amount)})`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `A customer placed an order ${ago} but hasn't paid yet. A quick call or WhatsApp from ` +
        `you is the best way to close it — messages are easy to ignore, a personal follow-up isn't.\n\n` +
        `CUSTOMER\n` +
        `${p.customerName ?? 'Unknown'} — ${p.customerPhone ?? 'no phone on file'}\n\n` +
        `ORDER (${formatNaira(p.amount)})\n` +
        (p.itemsText ? `${p.itemsText}\n` : '- (no items on record)\n') +
        `\nOrder ID: ${p.orderId}\n` +
        (p.dashboardUrl ? `View order: ${p.dashboardUrl}\n` : '') +
        `\nTip: if they've changed their mind, you can cancel the order from your dashboard and ` +
        `the AI will let them know politely in the chat.`,
    };
  },
  whatsapp(p: OrderFollowupPayload): { body: string } {
    const ago = p.hoursPending ? `~${p.hoursPending}h ago` : 'recently';
    return {
      body:
        `📞 Unfinished order — worth a follow-up call\n\n` +
        `${p.customerName ?? 'A customer'} (${p.customerPhone ?? 'no phone'}) placed an order ${ago} ` +
        `but hasn't paid.\n\n` +
        `Order #${orderShort(p.orderId)} — ${formatNaira(p.amount)}\n` +
        (p.itemsText ? `${p.itemsText}\n\n` : '\n') +
        `A quick call/WhatsApp from you closes these best. (Changed their mind? Cancel it in your ` +
        `dashboard and the AI will tell them politely.)`,
    };
  },
};
