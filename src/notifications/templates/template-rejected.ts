export interface TemplateRejectedPayload {
  templateName: string;
  language?: string;
  reason: string;
  suggestion: string;
  canAutoFix: boolean;
  businessName?: string;
  ownerName?: string;
}

export const templateRejectedTemplate = {
  email(p: TemplateRejectedPayload): { subject: string; body: string } {
    const lang = p.language ? ` (${p.language})` : '';
    return {
      subject: `❌ WhatsApp template rejected — ${p.templateName}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your WhatsApp message template was rejected by Meta and has been removed:\n\n` +
        `Template: ${p.templateName}${lang}\n` +
        `Rejection reason: ${p.reason}\n\n` +
        `Suggested fix:\n` +
        `${p.suggestion}\n\n` +
        `What to do next:\n` +
        `1. Edit the template to address the rejection reason\n` +
        `2. Re-submit it for approval\n` +
        `3. Wait for Meta's review (usually 24-48 hours)\n\n` +
        `Manage templates: ${process.env.FRONTEND_URL}/templates\n\n` +
        `WhatsApp template guidelines: https://developers.facebook.com/docs/whatsapp/message-templates/guidelines\n\n` +
        `Need help? Reply to this email or contact support.`,
    };
  },
  whatsapp(p: TemplateRejectedPayload): { body: string } {
    const lang = p.language ? ` (${p.language})` : '';
    return {
      body:
        `❌ Template rejected\n\n` +
        `${p.templateName}${lang} was rejected by Meta.\n\n` +
        `Reason: ${p.reason}\n\n` +
        `💡 Suggested fix:\n${p.suggestion}\n\n` +
        `Edit and re-submit the template from your dashboard.`,
    };
  },
};
