/**
 * Notification taxonomy. Every value here MUST match a member of the Prisma
 * `NotificationType` enum in schema.prisma exactly — each one persists under
 * its own real DB enum value.
 */
export enum NotificationType {
  ORDER_PAID = 'ORDER_PAID',
  LOW_STOCK = 'LOW_STOCK',
  OUT_OF_STOCK = 'OUT_OF_STOCK',
  SUPPORT_ESCALATION = 'SUPPORT_ESCALATION',
  HUMAN_TAKEOVER_REQUESTED = 'HUMAN_TAKEOVER_REQUESTED',
  REFUND_ESCALATED = 'REFUND_ESCALATED',
  REFUND_EXECUTED = 'REFUND_EXECUTED',
  SHIPMENT_DELIVERED = 'SHIPMENT_DELIVERED',
  RESUME_AGENT_PROMPT = 'RESUME_AGENT_PROMPT',
  SECURITY_ALERT = 'SECURITY_ALERT',
  // Re-engagement: nudge the business to follow up (call/email) on an unpaid order.
  ORDER_FOLLOWUP = 'ORDER_FOLLOWUP',
  // Stage 5 — BSP migration.
  MIGRATION_COMPLETE = 'MIGRATION_COMPLETE',
  MIGRATION_TEMPLATES_REPORT = 'MIGRATION_TEMPLATES_REPORT',
  // Stage 6 — lifecycle webhooks + reconciliation.
  QUALITY_DEGRADED = 'QUALITY_DEGRADED',
  NAME_REJECTED = 'NAME_REJECTED',
  ACCOUNT_REVIEW_REJECTED = 'ACCOUNT_REVIEW_REJECTED',
  CAPABILITY_CHANGED = 'CAPABILITY_CHANGED',
  RECONCILIATION_ALERT = 'RECONCILIATION_ALERT',
  // Stage 7 — WhatsApp template guardrails.
  TEMPLATE_QUALITY_DEGRADED = 'TEMPLATE_QUALITY_DEGRADED',
  TEMPLATE_REJECTED = 'TEMPLATE_REJECTED',
  TEMPLATE_PAUSED = 'TEMPLATE_PAUSED',
  // Service billing
  SERVICE_ENABLED = 'SERVICE_ENABLED',
  SERVICE_DISABLED = 'SERVICE_DISABLED',
  SERVICE_BILLED = 'SERVICE_BILLED',
  PAYOUT_COMPLETED = 'PAYOUT_COMPLETED',
  PAYOUT_FAILED = 'PAYOUT_FAILED',
  AI_ASSISTANT_PAUSED_FOR_DEFICIT = 'AI_ASSISTANT_PAUSED_FOR_DEFICIT',
  CARD_ADDED = 'CARD_ADDED',
  WITHDRAWAL_REQUESTED = 'WITHDRAWAL_REQUESTED',
  WITHDRAWAL_APPROVED = 'WITHDRAWAL_APPROVED',
  WITHDRAWAL_REJECTED = 'WITHDRAWAL_REJECTED',
  CONVERSATION_CAP_WARNING = 'CONVERSATION_CAP_WARNING',
  // Dunning (Phase 4)
  CARD_CHARGE_FAILED = 'CARD_CHARGE_FAILED',
  CARD_UPDATE_REQUIRED = 'CARD_UPDATE_REQUIRED',
  SERVICES_DEGRADED = 'SERVICES_DEGRADED',
  SERVICES_SUSPENDED = 'SERVICES_SUSPENDED',
  SERVICES_RESUMED = 'SERVICES_RESUMED',
}

export enum NotificationChannel {
  EMAIL = 'EMAIL',
  WHATSAPP = 'WHATSAPP',
}

// WhatsApp requires an explicit owner preference and recipient-policy permission.
export const DEFAULT_NOTIFICATION_PREFS: Record<NotificationType, NotificationChannel[]> = {
  [NotificationType.ORDER_PAID]: [NotificationChannel.EMAIL],
  [NotificationType.LOW_STOCK]: [NotificationChannel.EMAIL],
  [NotificationType.OUT_OF_STOCK]: [NotificationChannel.EMAIL],
  [NotificationType.SUPPORT_ESCALATION]: [NotificationChannel.EMAIL],
  [NotificationType.HUMAN_TAKEOVER_REQUESTED]: [NotificationChannel.EMAIL],
  [NotificationType.REFUND_ESCALATED]: [NotificationChannel.EMAIL],
  [NotificationType.REFUND_EXECUTED]: [NotificationChannel.EMAIL],
  [NotificationType.SHIPMENT_DELIVERED]: [NotificationChannel.EMAIL],
  [NotificationType.RESUME_AGENT_PROMPT]: [NotificationChannel.EMAIL],
  // Improvement #4 — owner security alert. EMAIL by default (per spec).
  [NotificationType.SECURITY_ALERT]: [NotificationChannel.EMAIL],
  [NotificationType.ORDER_FOLLOWUP]: [NotificationChannel.EMAIL],
  [NotificationType.MIGRATION_COMPLETE]: [NotificationChannel.EMAIL],
  [NotificationType.MIGRATION_TEMPLATES_REPORT]: [NotificationChannel.EMAIL],
  [NotificationType.QUALITY_DEGRADED]: [NotificationChannel.EMAIL],
  [NotificationType.NAME_REJECTED]: [NotificationChannel.EMAIL],
  [NotificationType.ACCOUNT_REVIEW_REJECTED]: [NotificationChannel.EMAIL],
  [NotificationType.CAPABILITY_CHANGED]: [NotificationChannel.EMAIL],
  [NotificationType.RECONCILIATION_ALERT]: [NotificationChannel.EMAIL],
  [NotificationType.TEMPLATE_QUALITY_DEGRADED]: [NotificationChannel.EMAIL],
  [NotificationType.TEMPLATE_REJECTED]: [NotificationChannel.EMAIL],
  [NotificationType.TEMPLATE_PAUSED]: [NotificationChannel.EMAIL],
  [NotificationType.SERVICE_ENABLED]: [NotificationChannel.EMAIL],
  [NotificationType.SERVICE_DISABLED]: [NotificationChannel.EMAIL],
  [NotificationType.SERVICE_BILLED]: [NotificationChannel.EMAIL],
  [NotificationType.PAYOUT_COMPLETED]: [NotificationChannel.EMAIL],
  [NotificationType.PAYOUT_FAILED]: [NotificationChannel.EMAIL],
  [NotificationType.AI_ASSISTANT_PAUSED_FOR_DEFICIT]: [NotificationChannel.EMAIL],
  [NotificationType.CARD_ADDED]: [NotificationChannel.EMAIL],
  [NotificationType.WITHDRAWAL_REQUESTED]: [NotificationChannel.EMAIL],
  [NotificationType.WITHDRAWAL_APPROVED]: [NotificationChannel.EMAIL],
  [NotificationType.WITHDRAWAL_REJECTED]: [NotificationChannel.EMAIL],
  [NotificationType.CONVERSATION_CAP_WARNING]: [NotificationChannel.EMAIL],
  [NotificationType.CARD_CHARGE_FAILED]: [NotificationChannel.EMAIL],
  [NotificationType.CARD_UPDATE_REQUIRED]: [NotificationChannel.EMAIL],
  [NotificationType.SERVICES_DEGRADED]: [NotificationChannel.EMAIL],
  [NotificationType.SERVICES_SUSPENDED]: [NotificationChannel.EMAIL],
  [NotificationType.SERVICES_RESUMED]: [NotificationChannel.EMAIL],
};
