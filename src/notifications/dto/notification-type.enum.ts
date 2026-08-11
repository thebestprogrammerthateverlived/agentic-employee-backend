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
}

export enum NotificationChannel {
  EMAIL = 'EMAIL',
  WHATSAPP = 'WHATSAPP',
}

export const DEFAULT_NOTIFICATION_PREFS: Record<NotificationType, NotificationChannel[]> = {
  [NotificationType.ORDER_PAID]: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
  [NotificationType.LOW_STOCK]: [NotificationChannel.EMAIL],
  [NotificationType.OUT_OF_STOCK]: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
  [NotificationType.SUPPORT_ESCALATION]: [NotificationChannel.EMAIL],
  [NotificationType.HUMAN_TAKEOVER_REQUESTED]: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
  [NotificationType.REFUND_ESCALATED]: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
  [NotificationType.REFUND_EXECUTED]: [NotificationChannel.WHATSAPP],
  [NotificationType.SHIPMENT_DELIVERED]: [NotificationChannel.EMAIL],
  [NotificationType.RESUME_AGENT_PROMPT]: [NotificationChannel.WHATSAPP],
  // Improvement #4 — owner security alert. EMAIL by default (per spec).
  [NotificationType.SECURITY_ALERT]: [NotificationChannel.EMAIL],
  // Re-engagement: hit both channels — a call-to-follow-up should be hard to miss.
  [NotificationType.ORDER_FOLLOWUP]: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
};
