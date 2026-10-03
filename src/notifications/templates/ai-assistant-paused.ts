export interface AiAssistantPausedPayload {
  reason: string;
}

export function renderAiAssistantPausedEmail(p: AiAssistantPausedPayload) {
  return {
    subject: 'Your AI assistant has been paused',
    body: `Your AI assistant has been paused.\n\nReason: ${p.reason}\n\nPlease check your dashboard to resolve this issue and resume service.`,
  };
}

export function renderAiAssistantPausedWhatsapp(p: AiAssistantPausedPayload) {
  return {
    text: `⚠️ Your AI assistant has been paused.\n\nReason: ${p.reason}\n\nCheck your dashboard to fix this.`,
  };
}

export const aiAssistantPausedTemplate = {
  email: renderAiAssistantPausedEmail,
  whatsapp: renderAiAssistantPausedWhatsapp,
};
