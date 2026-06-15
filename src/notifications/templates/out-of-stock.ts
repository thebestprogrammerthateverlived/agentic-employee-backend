export interface OutOfStockPayload {
  productName: string;
  businessName?: string;
  ownerName?: string;
}

export const outOfStockTemplate = {
  email(p: OutOfStockPayload): { subject: string; body: string } {
    return {
      subject: `Out of stock: ${p.productName}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `"${p.productName}" is now OUT OF STOCK at ${p.businessName ?? 'your store'}. ` +
        `Your agent will keep answering customer questions, but it can't sell this item until you restock.`,
    };
  },
  whatsapp(p: OutOfStockPayload): { body: string } {
    return {
      body: `"${p.productName}" is now out of stock — restock to keep selling it.`,
    };
  },
};
