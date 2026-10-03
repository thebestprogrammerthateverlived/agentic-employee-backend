export interface ServiceDisabledPayload {
  serviceName: string;
}

export function renderServiceDisabledEmail(p: ServiceDisabledPayload) {
  return {
    subject: `Service disabled: ${p.serviceName}`,
    body: `You've disabled ${p.serviceName} on your shop.\n\nYou can re-enable it at any time from your dashboard.`,
  };
}

export function renderServiceDisabledWhatsapp(p: ServiceDisabledPayload) {
  return {
    text: `${p.serviceName} has been disabled.\n\nRe-enable anytime from your dashboard.`,
  };
}

export const serviceDisabledTemplate = {
  email: renderServiceDisabledEmail,
  whatsapp: renderServiceDisabledWhatsapp,
};
