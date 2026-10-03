export interface PayoutCompletedPayload {
  amountNgn: number;
  bankName: string;
  bankAccountLast4: string;
}

function formatNaira(n: number): string {
  return `₦${n.toLocaleString('en-NG')}`;
}

export function renderPayoutCompletedEmail(p: PayoutCompletedPayload) {
  return {
    subject: `${formatNaira(p.amountNgn)} sent to your bank`,
    body: `Your withdrawal of ${formatNaira(p.amountNgn)} has been sent to ${p.bankName} (****${p.bankAccountLast4}).\n\nIt should arrive in your account within 1-2 business days.`,
  };
}

export function renderPayoutCompletedWhatsapp(p: PayoutCompletedPayload) {
  return {
    text: `💸 ${formatNaira(p.amountNgn)} sent to ${p.bankName} (****${p.bankAccountLast4}).\n\nShould arrive in 1-2 business days.`,
  };
}

export const payoutCompletedTemplate = {
  email: renderPayoutCompletedEmail,
  whatsapp: renderPayoutCompletedWhatsapp,
};
