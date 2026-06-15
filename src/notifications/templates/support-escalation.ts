export interface SupportEscalationPayload {
  reason: string;
  ownerName?: string;
  ownerEmail?: string;
  ownerPhone?: string;
  businessName?: string;
  transcriptExcerpt?: string;
  dashboardUrl?: string;
}

export const supportEscalationTemplate = {
  email(p: SupportEscalationPayload): { subject: string; body: string } {
    return {
      subject: `[support] ${p.businessName ?? 'business'} — ${p.reason.slice(0, 80)}`,
      body:
        `An AgentEmployee owner asked for human support.\n\n` +
        `Reason: ${p.reason}\n\n` +
        `OWNER\n` +
        `  Name:    ${p.ownerName ?? 'n/a'}\n` +
        `  Email:   ${p.ownerEmail ?? 'n/a'}\n` +
        `  Phone:   ${p.ownerPhone ?? 'n/a'}\n` +
        `  Business: ${p.businessName ?? 'n/a'}\n\n` +
        (p.transcriptExcerpt
          ? `RECENT CONVERSATION\n${p.transcriptExcerpt}\n\n`
          : '') +
        (p.dashboardUrl ? `Dashboard: ${p.dashboardUrl}\n\n` : '') +
        `-- AgentEmployee support escalation bot`,
    };
  },
  whatsapp(p: SupportEscalationPayload): { body: string } {
    return {
      body: `Support request opened: ${p.reason}. Our team will reach out shortly.`,
    };
  },
};
