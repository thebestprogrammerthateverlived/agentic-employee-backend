export interface ServiceEnabledPayload {
  serviceName: string;
  priceDescription: string;
}

export function renderServiceEnabledEmail(p: ServiceEnabledPayload) {
  return {
    subject: `Service enabled: ${p.serviceName}`,
    body: `You've enabled ${p.serviceName} on your shop.\n\n${p.priceDescription}\n\nYou can turn it off at any time from your dashboard.`,
  };
}

export function renderServiceEnabledWhatsapp(p: ServiceEnabledPayload) {
  return {
    text: `✅ ${p.serviceName} is now active.\n${p.priceDescription}\n\nManage from your dashboard.`,
  };
}

export const serviceEnabledTemplate = {
  email: renderServiceEnabledEmail,
  whatsapp: renderServiceEnabledWhatsapp,
};
