export interface CardUpdateRequiredPayload {
  reason?: string;
  amountNgn?: number;
  daysUntilDegradation?: number;
  businessName?: string;
  ownerName?: string;
}

function formatNaira(n: number): string {
  return `₦${n.toLocaleString('en-NG')}`;
}

export const cardUpdateRequiredTemplate = {
  email(p: CardUpdateRequiredPayload): { subject: string; body: string } {
    const amount = p.amountNgn ? formatNaira(p.amountNgn) : '';
    return {
      subject: `🔴 Action required: Update your payment card at ${p.businessName ?? 'your store'}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your payment card needs to be updated immediately.\n\n` +
        (p.reason ? `Reason: ${p.reason}\n\n` : '') +
        (p.amountNgn
          ? `We've been unable to charge ${amount} for your service subscription.\n\n`
          : '') +
        `Please update your payment method in your dashboard settings as soon as possible.\n\n` +
        (p.daysUntilDegradation
          ? `If we can't process payment within ${p.daysUntilDegradation} day${p.daysUntilDegradation > 1 ? 's' : ''}, your services will be temporarily paused.\n\n`
          : '') +
        `Log in to your dashboard → Settings → Payment Methods to update your card.`,
    };
  },
  whatsapp(p: CardUpdateRequiredPayload): { body: string } {
    const amount = p.amountNgn ? formatNaira(p.amountNgn) : '';
    return {
      body:
        `🔴 Action required: Update your payment card\n\n` +
        (p.reason ? `${p.reason}\n\n` : '') +
        (p.amountNgn ? `We couldn't charge ${amount} for your subscription.\n\n` : '') +
        `Please update your payment method in your dashboard settings immediately` +
        (p.daysUntilDegradation
          ? ` — services will pause in ${p.daysUntilDegradation} day${p.daysUntilDegradation > 1 ? 's' : ''} if we can't process payment.`
          : '.'),
    };
  },
};
