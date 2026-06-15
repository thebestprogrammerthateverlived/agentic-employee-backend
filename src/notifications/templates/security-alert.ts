export interface SecurityAlertPayload {
  /** Last-4 / masked customer phone — the number to block/report. */
  customerPhoneHint: string;
  /** Number of detected breach attempts that triggered the alert. */
  attempts: number;
  /** Short, non-sensitive summary of what was detected (pattern names). */
  detail?: string;
  ownerName?: string;
  businessName?: string;
  dashboardUrl?: string;
}

/**
 * Improvement #4 — owner alert when a customer persistently attempts to breach
 * the agent (prompt injection / secret/credential/admin probing). Fired ONCE
 * per cooldown window after the STOP threshold is crossed. EMAIL channel.
 */
export const securityAlertTemplate = {
  email(p: SecurityAlertPayload): { subject: string; body: string } {
    return {
      subject: `[security] Suspicious WhatsApp activity at ${p.businessName ?? 'your store'}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `A WhatsApp number has repeatedly tried to manipulate or extract information ` +
        `from your AI assistant at ${p.businessName ?? 'your store'} ` +
        `(${p.attempts} flagged attempts).\n\n` +
        `Your assistant has stopped replying to this number for a cooldown period, ` +
        `but we recommend you BLOCK and REPORT it on WhatsApp:\n` +
        `  Number: ${p.customerPhoneHint}\n` +
        (p.detail ? `  Detected: ${p.detail}\n` : '') +
        `\nNo customer data, credentials, or settings were exposed — your assistant ` +
        `is built to refuse these requests. This notice is just so you can block the sender.\n` +
        (p.dashboardUrl ? `\nDashboard: ${p.dashboardUrl}\n` : '') +
        `\n-- AgentEmployee security`,
    };
  },
  whatsapp(p: SecurityAlertPayload): { body: string } {
    return {
      body:
        `Security notice: a WhatsApp number (${p.customerPhoneHint}) repeatedly tried to ` +
        `manipulate your AI assistant. We've paused replies to it — consider blocking/reporting the number.`,
    };
  },
};
