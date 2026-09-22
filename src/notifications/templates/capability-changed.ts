export interface CapabilityChangedPayload {
  change: string;
  ownerName?: string;
  businessName?: string;
}

export const capabilityChangedTemplate = {
  email(p: CapabilityChangedPayload): { subject: string; body: string } {
    return {
      subject: `[capability] WhatsApp account capability updated`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `A capability on your WhatsApp Business Account for ${p.businessName ?? 'your store'} has changed:\n\n` +
        `${p.change}\n\n` +
        `This is typically a positive change — for example, after Meta verifies your business, ` +
        `the phone number limit increases from 2 to 20.\n\n` +
        `-- AgentEmployee`,
    };
  },
  whatsapp(p: CapabilityChangedPayload): { body: string } {
    return {
      body:
        `Capability update for ${p.businessName ?? 'your store'}: ${p.change}`,
    };
  },
};
