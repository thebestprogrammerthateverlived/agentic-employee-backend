export interface LowStockPayload {
  productName: string;
  count: number;
  businessName?: string;
  ownerName?: string;
}

export const lowStockTemplate = {
  email(p: LowStockPayload): { subject: string; body: string } {
    return {
      subject: `Low stock: ${p.productName} (${p.count} left)`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `"${p.productName}" is running low at ${p.businessName ?? 'your store'} — only ${p.count} left. ` +
        `Restock soon so your agent can keep selling it.`,
    };
  },
  whatsapp(p: LowStockPayload): { body: string } {
    return {
      body: `Heads up — "${p.productName}" is low. Only ${p.count} left.`,
    };
  },
};
