export interface ServicesDegradedPayload {
  reason: string;
  businessName?: string;
  ownerName?: string;
}

export const servicesDegradedTemplate = {
  email(p: ServicesDegradedPayload): { subject: string; body: string } {
    return {
      subject: `⚠️ Services temporarily paused at ${p.businessName ?? 'your store'}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your services have been temporarily paused due to a billing issue.\n\n` +
        `Reason: ${p.reason}\n\n` +
        `What this means:\n` +
        `• Your AI assistant is temporarily unavailable\n` +
        `• Other paid features are paused\n` +
        `• Your store is not taking new orders\n\n` +
        `To restore your services:\n` +
        `1. Log in to your dashboard\n` +
        `2. Go to Settings → Payment Methods\n` +
        `3. Update your payment card or make a manual payment\n\n` +
        `Your services will resume automatically once payment is successful.`,
    };
  },
  whatsapp(p: ServicesDegradedPayload): { body: string } {
    return {
      body:
        `⚠️ Services temporarily paused\n\n` +
        `${p.reason}\n\n` +
        `Your AI assistant and paid features are paused. Update your payment method in your dashboard to restore services immediately.`,
    };
  },
};
