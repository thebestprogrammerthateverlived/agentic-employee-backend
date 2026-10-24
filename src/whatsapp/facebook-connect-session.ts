/** Stable JSON records shared by token-only consent, activation and FINISH delivery. */
export interface FacebookTokenExchange {
  status: string;
  at?: string;
  source?: 'embedded_signup_v4';
  clientSessionId?: string;
}

export interface FacebookSignupCompletion {
  event: 'FINISH' | 'FINISH_ONLY_WABA' | 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';
  wabaId: string;
  phoneNumberId?: string;
  at: string;
}

export function facebookSessionSteps(value: unknown): {
  token_exchange?: FacebookTokenExchange;
  embedded_signup_completion?: FacebookSignupCompletion;
} {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function isEmbeddedSignupConsent(value: unknown): boolean {
  return facebookSessionSteps(value).token_exchange?.source === 'embedded_signup_v4';
}
