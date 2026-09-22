export interface MigrationCompletePayload {
  phoneNumber: string;
  sourceProvider?: string;
  ownerName?: string;
  businessName?: string;
}

export const migrationCompleteTemplate = {
  email(p: MigrationCompletePayload) {
    const from = p.sourceProvider ? ` from ${p.sourceProvider}` : '';
    return {
      subject: 'WhatsApp number migrated successfully',
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your WhatsApp number ${p.phoneNumber} has been migrated${from} to ${p.businessName ?? 'your store'}. ` +
        `Your AI agent is now active and ready to serve customers on this number.\n\n` +
        `No further action is needed — messages will start flowing through your new agent immediately.\n\n` +
        `If you have any questions, reply to this email or message us on the control number.`,
    };
  },
  whatsapp(p: MigrationCompletePayload) {
    const from = p.sourceProvider ? ` from ${p.sourceProvider}` : '';
    return {
      body: `Your WhatsApp number ${p.phoneNumber} has been migrated${from} successfully. Your AI agent is now active on this number.`,
    };
  },
};
