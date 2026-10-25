import { Injectable, Logger } from '@nestjs/common';

import { NotificationType as PrismaNotificationType } from '../generated/prisma/enums';
import { PrismaService } from '../common/services/prisma.service';
import { EmailChannel } from './channels/email.channel';
import { WhatsappChannel } from './channels/whatsapp.channel';
import type {
  ChannelSendResult,
  NotificationChannelAdapter,
} from './channels/notification-channel.interface';
import {
  DEFAULT_NOTIFICATION_PREFS,
  NotificationChannel,
  NotificationType,
} from './dto/notification-type.enum';
import { orderPaidTemplate, type OrderPaidPayload } from './templates/order-paid';
import { lowStockTemplate, type LowStockPayload } from './templates/low-stock';
import { outOfStockTemplate, type OutOfStockPayload } from './templates/out-of-stock';
import {
  supportEscalationTemplate,
  type SupportEscalationPayload,
} from './templates/support-escalation';
import {
  humanTakeoverRequestedTemplate,
  type HumanTakeoverPayload,
} from './templates/human-takeover-requested';
import {
  refundEscalatedTemplate,
  type RefundEscalatedPayload,
} from './templates/refund-escalated';
import {
  refundExecutedTemplate,
  type RefundExecutedPayload,
} from './templates/refund-executed';
import {
  shipmentDeliveredTemplate,
  type ShipmentDeliveredPayload,
} from './templates/shipment-delivered';
import {
  resumeAgentPromptTemplate,
  type ResumeAgentPromptPayload,
} from './templates/resume-agent-prompt';
import {
  securityAlertTemplate,
  type SecurityAlertPayload,
} from './templates/security-alert';
import {
  orderFollowupTemplate,
  type OrderFollowupPayload,
} from './templates/order-followup';
import {
  migrationCompleteTemplate,
  type MigrationCompletePayload,
} from './templates/migration-complete';
import {
  migrationTemplatesReportTemplate,
  type MigrationTemplatesReportPayload,
} from './templates/migration-templates-report';
import {
  qualityDegradedTemplate,
  type QualityDegradedPayload,
} from './templates/quality-degraded';
import {
  nameRejectedTemplate,
  type NameRejectedPayload,
} from './templates/name-rejected';
import {
  accountReviewRejectedTemplate,
  type AccountReviewRejectedPayload,
} from './templates/account-review-rejected';
import {
  capabilityChangedTemplate,
  type CapabilityChangedPayload,
} from './templates/capability-changed';
import {
  reconciliationAlertTemplate,
  type ReconciliationAlertPayload,
} from './templates/reconciliation-alert';
import {
  serviceEnabledTemplate,
  type ServiceEnabledPayload,
} from './templates/service-enabled';
import {
  serviceDisabledTemplate,
  type ServiceDisabledPayload,
} from './templates/service-disabled';
import {
  serviceBilledTemplate,
  type ServiceBilledPayload,
} from './templates/service-billed';
import {
  payoutCompletedTemplate,
  type PayoutCompletedPayload,
} from './templates/payout-completed';
import {
  aiAssistantPausedTemplate,
  type AiAssistantPausedPayload,
} from './templates/ai-assistant-paused';
import {
  withdrawalRequestedTemplate,
  type WithdrawalRequestedPayload,
} from './templates/withdrawal-requested';
import {
  templateQualityDegradedTemplate,
  type TemplateQualityDegradedPayload,
} from './templates/template-quality-degraded';
import {
  templateRejectedTemplate,
  type TemplateRejectedPayload,
} from './templates/template-rejected';
import {
  templatePausedTemplate,
  type TemplatePausedPayload,
} from './templates/template-paused';
import {
  cardChargeFailedTemplate,
  type CardChargeFailedPayload,
} from './templates/card-charge-failed';
import {
  cardUpdateRequiredTemplate,
  type CardUpdateRequiredPayload,
} from './templates/card-update-required';
import {
  servicesDegradedTemplate,
  type ServicesDegradedPayload,
} from './templates/services-degraded';
import {
  servicesSuspendedTemplate,
  type ServicesSuspendedPayload,
} from './templates/services-suspended';
import {
  servicesResumedTemplate,
  type ServicesResumedPayload,
} from './templates/services-resumed';

// Discriminated union — keeps the public send() typed end-to-end.
type AnyPayload =
  | OrderPaidPayload
  | LowStockPayload
  | OutOfStockPayload
  | SupportEscalationPayload
  | HumanTakeoverPayload
  | RefundEscalatedPayload
  | RefundExecutedPayload
  | ShipmentDeliveredPayload
  | ResumeAgentPromptPayload
  | SecurityAlertPayload
  | OrderFollowupPayload
  | MigrationCompletePayload
  | MigrationTemplatesReportPayload
  | QualityDegradedPayload
  | NameRejectedPayload
  | AccountReviewRejectedPayload
  | CapabilityChangedPayload
  | ReconciliationAlertPayload
  | ServiceEnabledPayload
  | ServiceDisabledPayload
  | ServiceBilledPayload
  | PayoutCompletedPayload
  | AiAssistantPausedPayload
  | WithdrawalRequestedPayload
  | TemplateQualityDegradedPayload
  | TemplateRejectedPayload
  | TemplatePausedPayload
  | CardChargeFailedPayload
  | CardUpdateRequiredPayload
  | ServicesDegradedPayload
  | ServicesSuspendedPayload
  | ServicesResumedPayload;

interface RenderedTemplate {
  subject?: string;
  body: string;
}

interface PersistedNotification {
  id: string;
  channel: NotificationChannel;
  status: 'PENDING' | 'SENT' | 'FAILED';
}

interface NotificationDelivery {
  notification?: PersistedNotification;
  ok: boolean;
  error?: string;
}

/**
 * Centralised owner-alert delivery. Channels are pluggable (Email + WhatsApp
 * for MVP). Each call to send() persists one row per channel actually delivered
 * to, even if delivery fails — gives the dashboard a clean audit log.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailChannel: EmailChannel,
    private readonly whatsappChannel: WhatsappChannel,
  ) {}

  async send(
    businessId: string,
    type: NotificationType,
    channel: NotificationChannel | null,
    payload: AnyPayload,
  ): Promise<PersistedNotification[]> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        ownerEmail: true,
        ownerPhone: true,
        ownerName: true,
        businessName: true,
        notificationPrefs: true,
      },
    });
    if (!business) {
      this.logger.warn(`Notification skipped — unknown business ${businessId}`);
      return [];
    }

    // Hydrate payload with business identity (used by templates).
    const enriched = {
      ownerName: business.ownerName,
      businessName: business.businessName,
      ...(payload as Record<string, unknown>),
    } as AnyPayload;

    const preferredChannels = this.resolveChannels(business.notificationPrefs, type);
    const whatsappDisabled =
      channel === NotificationChannel.WHATSAPP &&
      !preferredChannels.includes(NotificationChannel.WHATSAPP);
    const channels = whatsappDisabled
      ? preferredChannels.filter((ch) => ch === NotificationChannel.EMAIL)
      : channel ? [channel] : preferredChannels;

    const results: PersistedNotification[] = [];
    const contact = { ownerEmail: business.ownerEmail, ownerPhone: business.ownerPhone };
    if (whatsappDisabled) {
      // Preserve the event on the merchant dashboard without overriding an
      // explicitly disabled WhatsApp channel or all-off event preference.
      try {
        const rendered = this.render(type, NotificationChannel.WHATSAPP, enriched);
        results.push(await this.prisma.notification.create({
          data: {
            businessId,
            type: type as unknown as PrismaNotificationType,
            channel: NotificationChannel.WHATSAPP,
            status: 'FAILED',
            subject: rendered.subject,
            body: rendered.body,
            payload: enriched as object,
            error: 'preference-disabled',
          },
          select: { id: true, channel: true, status: true },
        }) as PersistedNotification);
      } catch (err) {
        this.logger.error(
          `[notifications] persist skipped WhatsApp type=${type}: ${(err as Error).message}`,
        );
      }
    }

    let fallbackToEmail = false;
    for (const ch of channels) {
      try {
        const delivery = await this.sendOnChannel(businessId, type, ch, enriched, contact);
        if (delivery.notification) results.push(delivery.notification);
        if (ch === NotificationChannel.WHATSAPP && !delivery.ok) {
          fallbackToEmail = true;
        }
      } catch (err) {
        this.logger.error(
          `[notifications] persist/send failure type=${type} channel=${ch}: ${(err as Error).message}`,
        );
      }
    }
    if (fallbackToEmail && !channels.includes(NotificationChannel.EMAIL)) {
      try {
        const delivery = await this.sendOnChannel(
          businessId, type, NotificationChannel.EMAIL, enriched, contact,
        );
        if (delivery.notification) results.push(delivery.notification);
      } catch (err) {
        this.logger.error(
          `[notifications] email fallback failure type=${type}: ${(err as Error).message}`,
        );
      }
    }
    return results;
  }

  private resolveChannels(
    prefs: unknown,
    type: NotificationType,
  ): NotificationChannel[] {
    if (prefs && typeof prefs === 'object' && !Array.isArray(prefs)) {
      const value = (prefs as Record<string, unknown>)[type];
      if (Array.isArray(value)) {
        const filtered = value.filter(
          (c): c is NotificationChannel =>
            c === NotificationChannel.EMAIL || c === NotificationChannel.WHATSAPP,
        );
        return [...new Set(filtered)];
      }
    }
    return DEFAULT_NOTIFICATION_PREFS[type] ?? [];
  }

  private async sendOnChannel(
    businessId: string,
    type: NotificationType,
    channel: NotificationChannel,
    payload: AnyPayload,
    contact: { ownerEmail?: string | null; ownerPhone?: string | null },
  ): Promise<NotificationDelivery> {
    const rendered = this.render(type, channel, payload);
    const adapter = this.adapterFor(channel);

    // Every NotificationType is a real member of the Prisma enum, so each
    // persists under its own DB value. The cast bridges the parallel TS enum.
    const dbType = type as unknown as PrismaNotificationType;
    const persistPayload = payload as object;

    const recipient =
      channel === NotificationChannel.EMAIL ? contact.ownerEmail : contact.ownerPhone;

    const result: ChannelSendResult = recipient
      ? await adapter.send({
          businessId,
          to: recipient,
          subject: rendered.subject,
          body: rendered.body,
        })
      : { ok: false, error: 'recipient-missing' };

    // Delivery and persistence have separate outcomes: losing the dashboard
    // write must not hide a failed WhatsApp send from the email fallback.
    let notification: PersistedNotification | undefined;
    try {
      notification = await this.prisma.notification.create({
        data: {
          businessId,
          type: dbType,
          channel,
          status: result.ok ? 'SENT' : 'FAILED',
          subject: rendered.subject,
          body: rendered.body,
          payload: persistPayload,
          recipientHint: recipient ? this.hint(channel, recipient) : undefined,
          providerMessageId: result.providerMessageId,
          error: result.error,
          sentAt: result.ok ? new Date() : null,
        },
        select: { id: true, channel: true, status: true },
      }) as PersistedNotification;
    } catch (err) {
      this.logger.error(
        `[notifications] persist delivery failure type=${type} channel=${channel}: ${(err as Error).message}`,
      );
    }
    return { notification, ok: result.ok, error: result.error };
  }

  private adapterFor(channel: NotificationChannel): NotificationChannelAdapter {
    return channel === NotificationChannel.EMAIL ? this.emailChannel : this.whatsappChannel;
  }

  private hint(channel: NotificationChannel, value: string): string {
    if (channel === NotificationChannel.EMAIL) {
      const [user, domain] = value.split('@');
      if (!domain) return value;
      const masked = user.length <= 2 ? user : `${user[0]}***${user[user.length - 1]}`;
      return `${masked}@${domain}`;
    }
    // WhatsApp phone: keep last 4
    return value.length <= 4 ? value : `***${value.slice(-4)}`;
  }

  private render(
    type: NotificationType,
    channel: NotificationChannel,
    payload: AnyPayload,
  ): RenderedTemplate {
    switch (type) {
      case NotificationType.ORDER_PAID: {
        const p = payload as OrderPaidPayload;
        return channel === NotificationChannel.EMAIL
          ? orderPaidTemplate.email(p)
          : { body: orderPaidTemplate.whatsapp(p).body };
      }
      case NotificationType.ORDER_FOLLOWUP: {
        const p = payload as OrderFollowupPayload;
        return channel === NotificationChannel.EMAIL
          ? orderFollowupTemplate.email(p)
          : { body: orderFollowupTemplate.whatsapp(p).body };
      }
      case NotificationType.LOW_STOCK: {
        const p = payload as LowStockPayload;
        return channel === NotificationChannel.EMAIL
          ? lowStockTemplate.email(p)
          : { body: lowStockTemplate.whatsapp(p).body };
      }
      case NotificationType.OUT_OF_STOCK: {
        const p = payload as OutOfStockPayload;
        return channel === NotificationChannel.EMAIL
          ? outOfStockTemplate.email(p)
          : { body: outOfStockTemplate.whatsapp(p).body };
      }
      case NotificationType.SUPPORT_ESCALATION: {
        const p = payload as SupportEscalationPayload;
        return channel === NotificationChannel.EMAIL
          ? supportEscalationTemplate.email(p)
          : { body: supportEscalationTemplate.whatsapp(p).body };
      }
      case NotificationType.HUMAN_TAKEOVER_REQUESTED: {
        const p = payload as HumanTakeoverPayload;
        return channel === NotificationChannel.EMAIL
          ? humanTakeoverRequestedTemplate.email(p)
          : { body: humanTakeoverRequestedTemplate.whatsapp(p).body };
      }
      case NotificationType.REFUND_ESCALATED: {
        const p = payload as RefundEscalatedPayload;
        return channel === NotificationChannel.EMAIL
          ? refundEscalatedTemplate.email(p)
          : { body: refundEscalatedTemplate.whatsapp(p).body };
      }
      case NotificationType.REFUND_EXECUTED: {
        const p = payload as RefundExecutedPayload;
        return channel === NotificationChannel.EMAIL
          ? refundExecutedTemplate.email(p)
          : { body: refundExecutedTemplate.whatsapp(p).body };
      }
      case NotificationType.SHIPMENT_DELIVERED: {
        const p = payload as ShipmentDeliveredPayload;
        return channel === NotificationChannel.EMAIL
          ? shipmentDeliveredTemplate.email(p)
          : { body: shipmentDeliveredTemplate.whatsapp(p).body };
      }
      case NotificationType.RESUME_AGENT_PROMPT: {
        const p = payload as ResumeAgentPromptPayload;
        return channel === NotificationChannel.EMAIL
          ? resumeAgentPromptTemplate.email(p)
          : { body: resumeAgentPromptTemplate.whatsapp(p).body };
      }
      case NotificationType.SECURITY_ALERT: {
        const p = payload as SecurityAlertPayload;
        return channel === NotificationChannel.EMAIL
          ? securityAlertTemplate.email(p)
          : { body: securityAlertTemplate.whatsapp(p).body };
      }
      case NotificationType.MIGRATION_COMPLETE: {
        const p = payload as MigrationCompletePayload;
        return channel === NotificationChannel.EMAIL
          ? migrationCompleteTemplate.email(p)
          : { body: migrationCompleteTemplate.whatsapp(p).body };
      }
      case NotificationType.MIGRATION_TEMPLATES_REPORT: {
        const p = payload as MigrationTemplatesReportPayload;
        return channel === NotificationChannel.EMAIL
          ? migrationTemplatesReportTemplate.email(p)
          : { body: migrationTemplatesReportTemplate.whatsapp(p).body };
      }
      case NotificationType.QUALITY_DEGRADED: {
        const p = payload as QualityDegradedPayload;
        return channel === NotificationChannel.EMAIL
          ? qualityDegradedTemplate.email(p)
          : { body: qualityDegradedTemplate.whatsapp(p).body };
      }
      case NotificationType.NAME_REJECTED: {
        const p = payload as NameRejectedPayload;
        return channel === NotificationChannel.EMAIL
          ? nameRejectedTemplate.email(p)
          : { body: nameRejectedTemplate.whatsapp(p).body };
      }
      case NotificationType.ACCOUNT_REVIEW_REJECTED: {
        const p = payload as AccountReviewRejectedPayload;
        return channel === NotificationChannel.EMAIL
          ? accountReviewRejectedTemplate.email(p)
          : { body: accountReviewRejectedTemplate.whatsapp(p).body };
      }
      case NotificationType.CAPABILITY_CHANGED: {
        const p = payload as CapabilityChangedPayload;
        return channel === NotificationChannel.EMAIL
          ? capabilityChangedTemplate.email(p)
          : { body: capabilityChangedTemplate.whatsapp(p).body };
      }
      case NotificationType.RECONCILIATION_ALERT: {
        const p = payload as ReconciliationAlertPayload;
        return channel === NotificationChannel.EMAIL
          ? reconciliationAlertTemplate.email(p)
          : { body: reconciliationAlertTemplate.whatsapp(p).body };
      }
      case NotificationType.SERVICE_ENABLED: {
        const p = payload as ServiceEnabledPayload;
        return channel === NotificationChannel.EMAIL
          ? serviceEnabledTemplate.email(p)
          : { body: serviceEnabledTemplate.whatsapp(p).text };
      }
      case NotificationType.SERVICE_DISABLED: {
        const p = payload as ServiceDisabledPayload;
        return channel === NotificationChannel.EMAIL
          ? serviceDisabledTemplate.email(p)
          : { body: serviceDisabledTemplate.whatsapp(p).text };
      }
      case NotificationType.SERVICE_BILLED: {
        const p = payload as ServiceBilledPayload;
        return channel === NotificationChannel.EMAIL
          ? serviceBilledTemplate.email(p)
          : { body: serviceBilledTemplate.whatsapp(p).text };
      }
      case NotificationType.PAYOUT_COMPLETED: {
        const p = payload as PayoutCompletedPayload;
        return channel === NotificationChannel.EMAIL
          ? payoutCompletedTemplate.email(p)
          : { body: payoutCompletedTemplate.whatsapp(p).text };
      }
      case NotificationType.AI_ASSISTANT_PAUSED_FOR_DEFICIT: {
        const p = payload as AiAssistantPausedPayload;
        return channel === NotificationChannel.EMAIL
          ? aiAssistantPausedTemplate.email(p)
          : { body: aiAssistantPausedTemplate.whatsapp(p).text };
      }
      case NotificationType.WITHDRAWAL_REQUESTED: {
        const p = payload as WithdrawalRequestedPayload;
        return channel === NotificationChannel.EMAIL
          ? withdrawalRequestedTemplate.email(p)
          : { body: withdrawalRequestedTemplate.whatsapp(p).text };
      }
      case NotificationType.WITHDRAWAL_APPROVED: {
        return channel === NotificationChannel.EMAIL
          ? {
              subject: `Withdrawal approved`,
              body: `Your withdrawal request has been approved and is being processed.`,
            }
          : { body: `✅ Your withdrawal has been approved and is being processed.` };
      }
      case NotificationType.WITHDRAWAL_REJECTED: {
        const p = payload as any;
        return channel === NotificationChannel.EMAIL
          ? {
              subject: `Withdrawal rejected`,
              body: `Your withdrawal request has been rejected.\n\nReason: ${p.reason ?? 'No reason provided'}`,
            }
          : {
              body: `❌ Your withdrawal was rejected.\n\nReason: ${p.reason ?? 'No reason provided'}`,
            };
      }
      case NotificationType.CONVERSATION_CAP_WARNING: {
        return channel === NotificationChannel.EMAIL
          ? {
              subject: `Conversation limit warning`,
              body: `You're approaching your monthly conversation limit.\n\nCheck your dashboard for details.`,
            }
          : {
              body: `⚠️ You're approaching your monthly conversation limit. Check your dashboard.`,
            };
      }
      case NotificationType.TEMPLATE_QUALITY_DEGRADED: {
        const p = payload as TemplateQualityDegradedPayload;
        return channel === NotificationChannel.EMAIL
          ? templateQualityDegradedTemplate.email(p)
          : { body: templateQualityDegradedTemplate.whatsapp(p).body };
      }
      case NotificationType.TEMPLATE_REJECTED: {
        const p = payload as TemplateRejectedPayload;
        return channel === NotificationChannel.EMAIL
          ? templateRejectedTemplate.email(p)
          : { body: templateRejectedTemplate.whatsapp(p).body };
      }
      case NotificationType.TEMPLATE_PAUSED: {
        const p = payload as TemplatePausedPayload;
        return channel === NotificationChannel.EMAIL
          ? templatePausedTemplate.email(p)
          : { body: templatePausedTemplate.whatsapp(p).body };
      }
      case NotificationType.CARD_CHARGE_FAILED: {
        const p = payload as CardChargeFailedPayload;
        return channel === NotificationChannel.EMAIL
          ? cardChargeFailedTemplate.email(p)
          : { body: cardChargeFailedTemplate.whatsapp(p).body };
      }
      case NotificationType.CARD_UPDATE_REQUIRED: {
        const p = payload as CardUpdateRequiredPayload;
        return channel === NotificationChannel.EMAIL
          ? cardUpdateRequiredTemplate.email(p)
          : { body: cardUpdateRequiredTemplate.whatsapp(p).body };
      }
      case NotificationType.SERVICES_DEGRADED: {
        const p = payload as ServicesDegradedPayload;
        return channel === NotificationChannel.EMAIL
          ? servicesDegradedTemplate.email(p)
          : { body: servicesDegradedTemplate.whatsapp(p).body };
      }
      case NotificationType.SERVICES_SUSPENDED: {
        const p = payload as ServicesSuspendedPayload;
        return channel === NotificationChannel.EMAIL
          ? servicesSuspendedTemplate.email(p)
          : { body: servicesSuspendedTemplate.whatsapp(p).body };
      }
      case NotificationType.SERVICES_RESUMED: {
        const p = payload as ServicesResumedPayload;
        return channel === NotificationChannel.EMAIL
          ? servicesResumedTemplate.email(p)
          : { body: servicesResumedTemplate.whatsapp(p).body };
      }
      default:
        throw new Error(`Unknown notification type: ${type}`);
    }
  }

  // ---- Dashboard read model ----

  async list(
    businessId: string,
    opts: { type?: NotificationType; status?: string; limit?: number },
  ) {
    const take = Math.min(200, Math.max(1, opts.limit ?? 50));
    const dbType = opts.type
      ? (opts.type as unknown as PrismaNotificationType)
      : undefined;
    return this.prisma.notification.findMany({
      where: {
        businessId,
        ...(dbType ? { type: dbType } : {}),
        ...(opts.status ? { status: opts.status as 'PENDING' | 'SENT' | 'FAILED' } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        id: true,
        type: true,
        channel: true,
        status: true,
        subject: true,
        recipientHint: true,
        error: true,
        sentAt: true,
        createdAt: true,
      },
    });
  }
}
