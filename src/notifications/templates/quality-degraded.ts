export interface QualityDegradedPayload {
  phoneNumber: string;
  previousRating: string;
  newRating: string;
  currentLimit?: string;
  ownerName?: string;
  businessName?: string;
}

export const qualityDegradedTemplate = {
  email(p: QualityDegradedPayload): { subject: string; body: string } {
    return {
      subject: `[quality] WhatsApp quality dropped for ${p.phoneNumber}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `The quality rating for your WhatsApp number ${p.phoneNumber} at ${p.businessName ?? 'your store'} ` +
        `has changed from ${p.previousRating} to ${p.newRating}.\n\n` +
        (p.currentLimit ? `Current messaging limit: ${p.currentLimit}\n\n` : '') +
        `A lower quality rating can reduce the number of conversations you can start per day. ` +
        `To improve it, ensure your messages are timely, relevant, and expected by customers.\n\n` +
        `-- AgentEmployee`,
    };
  },
  whatsapp(p: QualityDegradedPayload): { body: string } {
    return {
      body:
        `Quality alert: your WhatsApp number ${p.phoneNumber} quality dropped from ` +
        `${p.previousRating} to ${p.newRating}. This may reduce your daily messaging limit. ` +
        `Ensure messages are timely and relevant to improve your rating.`,
    };
  },
};
