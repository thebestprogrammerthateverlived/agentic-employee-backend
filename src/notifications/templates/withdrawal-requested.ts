export interface WithdrawalRequestedPayload {
  amountNgn: number;
  status: string;
}

function formatNaira(n: number): string {
  return `₦${n.toLocaleString('en-NG')}`;
}

export function renderWithdrawalRequestedEmail(p: WithdrawalRequestedPayload) {
  return {
    subject: `Withdrawal of ${formatNaira(p.amountNgn)} — ${p.status}`,
    body: `Your withdrawal request for ${formatNaira(p.amountNgn)} has been submitted.\n\nStatus: ${p.status}\n\nYou'll be notified once it's been processed.`,
  };
}

export function renderWithdrawalRequestedWhatsapp(p: WithdrawalRequestedPayload) {
  return {
    text: `💰 Withdrawal request: ${formatNaira(p.amountNgn)}\n\nStatus: ${p.status}\n\nWe'll notify you when it's processed.`,
  };
}

export const withdrawalRequestedTemplate = {
  email: renderWithdrawalRequestedEmail,
  whatsapp: renderWithdrawalRequestedWhatsapp,
};
