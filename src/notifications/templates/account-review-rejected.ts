export interface AccountReviewRejectedPayload {
  wabaId: string;
  ownerName?: string;
  businessName?: string;
}

export const accountReviewRejectedTemplate = {
  email(p: AccountReviewRejectedPayload): { subject: string; body: string } {
    return {
      subject: `[account review] WhatsApp Business Account review rejected`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your WhatsApp Business Account (WABA ${p.wabaId}) for ${p.businessName ?? 'your store'} ` +
        `has been rejected during Meta's account review.\n\n` +
        `This means messaging may be restricted. Please check your Meta Business Suite ` +
        `for details and next steps to appeal or resolve the issue.\n\n` +
        `-- AgentEmployee`,
    };
  },
  whatsapp(p: AccountReviewRejectedPayload): { body: string } {
    return {
      body:
        `Account alert: your WhatsApp Business Account for ${p.businessName ?? 'your store'} was rejected ` +
        `during Meta's review. Check Meta Business Suite for details and next steps.`,
    };
  },
};
