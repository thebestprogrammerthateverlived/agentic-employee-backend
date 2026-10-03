export interface CardChargeFailedPayload {
  amountNgn: number;
  attemptNumber: number;
  nextRetryDays: number;
  businessName?: string;
  ownerName?: string;
}

function formatNaira(n: number): string {
  return `₦${n.toLocaleString('en-NG')}`;
}

export const cardChargeFailedTemplate = {
  email(p: CardChargeFailedPayload): { subject: string; body: string } {
    return {
      subject: `⚠️ Payment card charge failed at ${p.businessName ?? 'your store'}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `We tried charging your payment card ${formatNaira(p.amountNgn)} for your service subscription, but the charge failed.\n\n` +
        `This was attempt ${p.attemptNumber}. We'll automatically retry in ${p.nextRetryDays} day${p.nextRetryDays > 1 ? 's' : ''}.\n\n` +
        `What to do:\n` +
        `• Check that your card has sufficient funds\n` +
        `• Make sure your card is active and not expired\n` +
        `• If needed, update your payment method in your dashboard settings\n\n` +
        `If this continues, your services may be paused temporarily to protect your account.`,
    };
  },
  whatsapp(p: CardChargeFailedPayload): { body: string } {
    return {
      body:
        `⚠️ Payment card charge failed\n\n` +
        `We couldn't charge ${formatNaira(p.amountNgn)} for your service subscription.\n\n` +
        `We'll retry in ${p.nextRetryDays} day${p.nextRetryDays > 1 ? 's' : ''}. Please check your card and update it in your dashboard if needed.`,
    };
  },
};
