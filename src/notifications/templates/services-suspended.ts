export interface ServicesSuspendedPayload {
  amountNgn: number;
  businessName?: string;
  ownerName?: string;
}

function formatNaira(n: number): string {
  return `₦${n.toLocaleString('en-NG')}`;
}

export const servicesSuspendedTemplate = {
  email(p: ServicesSuspendedPayload): { subject: string; body: string } {
    return {
      subject: `🔴 Services suspended at ${p.businessName ?? 'your store'} — action required`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your services have been suspended due to repeated failed payment attempts.\n\n` +
        `Outstanding amount: ${formatNaira(p.amountNgn)}\n\n` +
        `All services are now suspended:\n` +
        `• AI assistant is offline\n` +
        `• Store is not accepting orders\n` +
        `• All paid features are unavailable\n\n` +
        `To restore your account:\n` +
        `1. Log in to your dashboard\n` +
        `2. Go to Settings → Payment Methods\n` +
        `3. Update your payment card and clear the outstanding balance\n\n` +
        `Your services will resume once payment is successful.\n\n` +
        `Need help? Contact support at customercare@agentic-employee.org`,
    };
  },
  whatsapp(p: ServicesSuspendedPayload): { body: string } {
    return {
      body:
        `🔴 Services suspended\n\n` +
        `Your account has been suspended due to repeated payment failures.\n\n` +
        `Outstanding: ${formatNaira(p.amountNgn)}\n\n` +
        `Update your payment method immediately in your dashboard to restore services.`,
    };
  },
};
