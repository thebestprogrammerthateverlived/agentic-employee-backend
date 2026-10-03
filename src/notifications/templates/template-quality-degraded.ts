export interface TemplateQualityDegradedPayload {
  templateName: string;
  language?: string;
  previousQuality: string;
  newQuality: string;
  businessName?: string;
  ownerName?: string;
}

export const templateQualityDegradedTemplate = {
  email(p: TemplateQualityDegradedPayload): { subject: string; body: string } {
    const lang = p.language ? ` (${p.language})` : '';
    return {
      subject: `⚠️ WhatsApp template quality alert — ${p.templateName}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your WhatsApp message template quality has dropped:\n\n` +
        `Template: ${p.templateName}${lang}\n` +
        `Quality: ${p.previousQuality} → ${p.newQuality}\n\n` +
        `What this means:\n` +
        `- ${p.newQuality === 'FLAGGED' ? 'Meta has flagged this template for review. It may be paused soon.' : `Lower quality can lead to delivery restrictions or template pausing.`}\n` +
        `- High rejection rates or spam reports may have caused this.\n\n` +
        `What to do:\n` +
        `- Review your template content and make sure it follows WhatsApp's guidelines\n` +
        `- Avoid sending to customers who haven't opted in\n` +
        `- Keep messages relevant and transactional\n\n` +
        `View your templates: ${process.env.FRONTEND_URL}/templates\n\n` +
        `WhatsApp guidelines: https://developers.facebook.com/docs/whatsapp/message-templates/guidelines`,
    };
  },
  whatsapp(p: TemplateQualityDegradedPayload): { body: string } {
    const lang = p.language ? ` (${p.language})` : '';
    return {
      body:
        `⚠️ Template quality alert\n\n` +
        `Your WhatsApp template quality dropped:\n` +
        `${p.templateName}${lang}\n` +
        `${p.previousQuality} → ${p.newQuality}\n\n` +
        `${p.newQuality === 'FLAGGED' ? '⚠️ Template flagged — may be paused soon.' : 'Lower quality can lead to restrictions.'}\n\n` +
        `Review your template and ensure it follows WhatsApp guidelines.`,
    };
  },
};
