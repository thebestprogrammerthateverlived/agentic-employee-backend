export interface HumanTakeoverPayload {
  customerName?: string | null;
  customerPhone?: string | null;
  reason?: string;
  conversationUrl?: string;
  businessName?: string;
  ownerName?: string;
}

export const humanTakeoverRequestedTemplate = {
  email(p: HumanTakeoverPayload): { subject: string; body: string } {
    return {
      subject: `Customer asked for a human — ${p.customerName ?? p.customerPhone ?? 'someone'}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `${p.customerName ?? 'A customer'} (${p.customerPhone ?? 'unknown'}) at ${p.businessName ?? 'your store'} is asking to talk to a human.\n\n` +
        (p.reason ? `Reason: ${p.reason}\n\n` : '') +
        (p.conversationUrl ? `Open the conversation: ${p.conversationUrl}\n` : ''),
    };
  },
  whatsapp(p: HumanTakeoverPayload): { body: string } {
    return {
      body:
        `${p.customerName ?? 'A customer'} asked for a human. ` +
        `Open your dashboard to take over the conversation.`,
    };
  },
};
