export interface TemplatePausedPayload {
  templateName: string;
  language?: string;
  reason: string;
  businessName?: string;
  ownerName?: string;
}

export const templatePausedTemplate = {
  email(p: TemplatePausedPayload): { subject: string; body: string } {
    const lang = p.language ? ` (${p.language})` : '';
    return {
      subject: `⏸️ WhatsApp template paused — ${p.templateName}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your WhatsApp message template has been paused by Meta:\n\n` +
        `Template: ${p.templateName}${lang}\n` +
        `Reason: ${p.reason}\n\n` +
        `What this means:\n` +
        `- You can't send messages using this template until it's unpaused\n` +
        `- This is usually due to quality issues, spam reports, or policy violations\n\n` +
        `What to do:\n` +
        `1. Review the template content and Meta's feedback\n` +
        `2. If the template violates policies, delete it and create a compliant one\n` +
        `3. If it's a false flag, you can appeal through Meta's Business Manager\n` +
        `4. Consider re-submitting a revised version if appropriate\n\n` +
        `Manage templates: ${process.env.FRONTEND_URL}/templates\n\n` +
        `WhatsApp template guidelines: https://developers.facebook.com/docs/whatsapp/message-templates/guidelines\n` +
        `Meta Business Manager: https://business.facebook.com/`,
    };
  },
  whatsapp(p: TemplatePausedPayload): { body: string } {
    const lang = p.language ? ` (${p.language})` : '';
    return {
      body:
        `⏸️ Template paused\n\n` +
        `${p.templateName}${lang} has been paused by Meta.\n\n` +
        `Reason: ${p.reason}\n\n` +
        `You can't send messages with this template until it's unpaused.\n\n` +
        `Review the content and consider revising or appealing.`,
    };
  },
};
