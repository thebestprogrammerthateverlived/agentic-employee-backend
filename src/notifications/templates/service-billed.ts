export interface ServiceBilledPayload {
  serviceName: string;
  amountNgn: number;
  period: string;
}

function formatNaira(n: number): string {
  return `₦${n.toLocaleString('en-NG')}`;
}

export function renderServiceBilledEmail(p: ServiceBilledPayload) {
  return {
    subject: `Monthly charge: ${formatNaira(p.amountNgn)} for ${p.serviceName}`,
    body: `Your ${p.serviceName} service has been billed ${formatNaira(p.amountNgn)} for ${p.period}.\n\nView your billing statement in your dashboard.`,
  };
}

export function renderServiceBilledWhatsapp(p: ServiceBilledPayload) {
  return {
    text: `📊 Monthly billing: ${formatNaira(p.amountNgn)} for ${p.serviceName} (${p.period}).\n\nCheck your dashboard for details.`,
  };
}

export const serviceBilledTemplate = {
  email: renderServiceBilledEmail,
  whatsapp: renderServiceBilledWhatsapp,
};
