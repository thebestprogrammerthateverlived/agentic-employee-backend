export interface ServicesResumedPayload {
  businessName?: string;
  ownerName?: string;
}

export const servicesResumedTemplate = {
  email(p: ServicesResumedPayload): { subject: string; body: string } {
    return {
      subject: `✅ Services restored at ${p.businessName ?? 'your store'}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Good news! Your services have been fully restored.\n\n` +
        `Your payment was successful and all features are now active:\n` +
        `• AI assistant is back online\n` +
        `• Store is accepting orders\n` +
        `• All paid features are available\n\n` +
        `Thank you for resolving the billing issue. If you have any questions, contact us at customercare@agentic-employee.org`,
    };
  },
  whatsapp(_p: ServicesResumedPayload): { body: string } {
    return {
      body:
        `✅ Services restored\n\n` +
        `Your payment was successful! Your AI assistant and all features are now active. Your store is back online.`,
    };
  },
};
