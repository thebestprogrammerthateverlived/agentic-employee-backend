/**
 * Delayed-ping payload for `conversation.resume.ping` BullMQ jobs.
 *
 * - `attempt` starts at 1 (the initial 30-min "is it quiet?" ping). The worker
 *   bumps it on each re-ping and stops at MAX_RESUME_PING_ATTEMPTS (3).
 * - The worker reads the conversation's CURRENT state on fire; if the owner
 *   has already resumed, the job no-ops. So missed pings are safe.
 */
export interface ConversationResumePingPayload {
  conversationId: string;
  businessId: string;
  attempt: number;
}
