import { Injectable, Logger } from '@nestjs/common';

import { NotificationType as PrismaNotificationType } from '../generated/prisma/enums';
import { PrismaService } from '../common/services/prisma.service';
import { EmailChannel } from './channels/email.channel';
import { WhatsappChannel } from './channels/whatsapp.channel';
import type { NotificationChannelAdapter } from './channels/notification-channel.interface';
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
  | ReconciliationAlertPayload;

interface RenderedTemplate {
  subject?: string;
  body: string;
}

interface PersistedNotification {
  id: string;
  channel: NotificationChannel;
  status: 'PENDING' | 'SENT' | 'FAILED';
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

    const channels = channel
      ? [channel]
      : this.resolveChannels(business.notificationPrefs, type);

    const results: PersistedNotification[] = [];
    for (const ch of channels) {
      try {
        results.push(
          await this.sendOnChannel(
            businessId,
            type,
            ch,
            enriched,
            {
              ownerEmail: business.ownerEmail,
              ownerPhone: business.ownerPhone,
            },
          ),
        );
      } catch (err) {
        this.logger.error(
          `[notifications] persist/send failure type=${type} channel=${ch}: ${(err as Error).message}`,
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
        return filtered;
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
  ): Promise<PersistedNotification> {
    const rendered = this.render(type, channel, payload);
    const adapter = this.adapterFor(channel);

    // Every NotificationType is a real member of the Prisma enum, so each
    // persists under its own DB value. The cast bridges the parallel TS enum.
    const dbType = type as unknown as PrismaNotificationType;
    const persistPayload = payload as object;

    const recipient =
      channel === NotificationChannel.EMAIL ? contact.ownerEmail : contact.ownerPhone;

    if (!recipient) {
      const row = await this.prisma.notification.create({
        data: {
          businessId,
          type: dbType,
          channel,
          status: 'FAILED',
          subject: rendered.subject,
          body: rendered.body,
          payload: persistPayload,
          error: 'recipient-missing',
        },
        select: { id: true, channel: true, status: true },
      });
      return row as PersistedNotification;
    }

    const result = await adapter.send({
      businessId,
      to: recipient,
      subject: rendered.subject,
      body: rendered.body,
    });

    const row = await this.prisma.notification.create({
      data: {
        businessId,
        type: dbType,
        channel,
        status: result.ok ? 'SENT' : 'FAILED',
        subject: rendered.subject,
        body: rendered.body,
        payload: persistPayload,
        recipientHint: this.hint(channel, recipient),
        providerMessageId: result.providerMessageId,
        error: result.error,
        sentAt: result.ok ? new Date() : null,
      },
      select: { id: true, channel: true, status: true },
    });
    return row as PersistedNotification;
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
