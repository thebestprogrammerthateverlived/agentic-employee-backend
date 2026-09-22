export interface NameRejectedPayload {
  phoneNumber: string;
  requestedName: string;
  rejectionReason?: string;
  ownerName?: string;
  businessName?: string;
}

export const nameRejectedTemplate = {
  email(p: NameRejectedPayload): { subject: string; body: string } {
    return {
      subject: `[name review] Display name rejected for ${p.phoneNumber}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Your requested display name "${p.requestedName}" for WhatsApp number ${p.phoneNumber} ` +
        `at ${p.businessName ?? 'your store'} was rejected by Meta.\n\n` +
        (p.rejectionReason ? `Reason: ${p.rejectionReason}\n\n` : '') +
        `You can submit a new display name from your WhatsApp Business Manager.\n\n` +
        `-- AgentEmployee`,
    };
  },
  whatsapp(p: NameRejectedPayload): { body: string } {
    return {
      body:
        `Name rejected: your requested display name "${p.requestedName}" for ${p.phoneNumber} ` +
        `was not approved.` +
        (p.rejectionReason ? ` Reason: ${p.rejectionReason}.` : '') +
        ` Submit a new name in WhatsApp Business Manager.`,
    };
  },
};
