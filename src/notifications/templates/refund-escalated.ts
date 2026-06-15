export interface RefundEscalatedPayload {
  orderId: string;
  amount?: number | string;
  customerName?: string | null;
  customerPhone?: string;
  reason?: string;
  businessName?: string;
  ownerName?: string;
  dashboardUrl?: string;
  /** Set true when the refund FAILED execution and the owner must intervene. */
  failed?: boolean;
}

export const refundEscalatedTemplate = {
  email(p: RefundEscalatedPayload): { subject: string; body: string } {
    return {
      subject: `Refund requested — order ${p.orderId.slice(-6).toUpperCase()}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `${p.customerName ?? 'A customer'} requested a refund on order ${p.orderId} at ${p.businessName ?? 'your store'}.\n` +
        (p.amount ? `Amount: ${p.amount}\n` : '') +
        (p.reason ? `Reason: ${p.reason}\n` : '') +
        (p.dashboardUrl ? `\nOpen the order: ${p.dashboardUrl}\n` : ''),
    };
  },
  whatsapp(p: RefundEscalatedPayload): { body: string } {
    return {
      body: `Refund request on order ${p.orderId.slice(-6).toUpperCase()} — open your dashboard to handle.`,
    };
  },
};
