export interface ReconciliationAlertPayload {
  phoneNumber?: string;
  issues: string[];
  ownerName?: string;
  businessName?: string;
}

export const reconciliationAlertTemplate = {
  email(p: ReconciliationAlertPayload): { subject: string; body: string } {
    const issueList = p.issues.map((i) => `  • ${i}`).join('\n');
    return {
      subject: `[health check] Issues found with your WhatsApp connection`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Our nightly health check found issues with your WhatsApp connection ` +
        `at ${p.businessName ?? 'your store'}` +
        (p.phoneNumber ? ` (${p.phoneNumber})` : '') +
        `:\n\n${issueList}\n\n` +
        `Some issues may resolve on their own, but if your AI agent stops responding ` +
        `to customers, you may need to reconnect your WhatsApp number from the dashboard.\n\n` +
        `-- AgentEmployee`,
    };
  },
  whatsapp(p: ReconciliationAlertPayload): { body: string } {
    return {
      body:
        `Health check alert for ${p.businessName ?? 'your store'}: ` +
        `${p.issues.length} issue${p.issues.length === 1 ? '' : 's'} found — ${p.issues.join('; ')}. ` +
        `Check your dashboard if your agent is not responding.`,
    };
  },
};
