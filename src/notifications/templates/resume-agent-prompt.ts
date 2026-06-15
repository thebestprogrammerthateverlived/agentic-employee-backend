export interface ResumeAgentPromptPayload {
  reason?: string;
  customerName?: string | null;
  businessName?: string;
  ownerName?: string;
}

export const resumeAgentPromptTemplate = {
  email(p: ResumeAgentPromptPayload): { subject: string; body: string } {
    return {
      subject: `Resume the agent? ${p.businessName ?? 'Your store'}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your agent is paused on the conversation with ${p.customerName ?? 'a customer'}.\n` +
        (p.reason ? `Reason: ${p.reason}\n\n` : '\n') +
        `Reply RESUME on WhatsApp to hand it back to the agent.`,
    };
  },
  whatsapp(p: ResumeAgentPromptPayload): { body: string } {
    return {
      body:
        `Reminder: your agent is paused for ${p.customerName ?? 'a customer'}. ` +
        `Reply RESUME to hand it back.`,
    };
  },
};
