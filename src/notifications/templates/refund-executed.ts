export interface RefundExecutedPayload {
  customerName?: string | null;
  customerPhone?: string;
  amount: number | string;
  refundId: string;
  orderId?: string;
  businessName?: string;
  ownerName?: string;
}

// MVP currency: NGN-only. Phase-2 widens to multi-currency.
function formatNaira(amount: number | string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  return `₦${n.toLocaleString('en-NG')}`;
}

export const refundExecutedTemplate = {
  email(p: RefundExecutedPayload): { subject: string; body: string } {
    return {
      subject: `Refund processed — ${p.businessName ?? 'your store'}`,
      body:
        `<p>Dear ${p.customerName ?? 'customer'},</p>` +
        `<p>Your refund of <b>${formatNaira(p.amount)}</b> from ${p.businessName ?? 'the store'} has been processed.</p>` +
        `<p>Funds should reflect in your account in 3&ndash;5 business days.</p>` +
        `<p>Reference: <code>${p.refundId}</code></p>` +
        `<p>&mdash; ${p.businessName ?? 'The team'}</p>`,
    };
  },
  whatsapp(p: RefundExecutedPayload): { body: string } {
    return {
      body:
        `Hi ${p.customerName ?? 'there'}! Your refund of ${formatNaira(p.amount)} ` +
        `has been processed and should reflect in 3–5 business days. ` +
        `Ref: ${p.refundId}. — ${p.businessName ?? ''}`.trim(),
    };
  },
};
