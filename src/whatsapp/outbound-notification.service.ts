import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import { ConversationWindowService } from './conversation-window.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';
import { SenderContext, WhatsappSenderService } from './whatsapp-sender.service';
import { TemplatesService } from './templates/templates.service';

/**
 * Transactional customer events that may be delivered AFTER the 24h
 * customer-service window has closed (e.g. a payment webhook hours later, a
 * delivery days later). Each maps to a positional template-param contract the
 * owner builds their approved template against — documented in the Settings UI:
 *   ORDER_PAID         → {{1}} order #, {{2}} total
 *   SHIPMENT_DELIVERED → {{1}} order #
 *   REFUND_EXECUTED    → {{1}} order #, {{2}} amount
 */
export type TransactionalEvent =
  | 'ORDER_PAID'
  | 'SHIPMENT_DELIVERED'
  | 'REFUND_EXECUTED';

interface EventTemplateMapping {
  templateName?: string;
  language?: string;
}

export interface SendCustomerTransactionalParams {
  businessId: string;
  conversationId: string;
  /** Pre-resolved sender context (avoids a second credential fetch). */
  ctx?: SenderContext;
  customerPhone: string;
  event: TransactionalEvent;
  /** What we'd send inside the 24h window (the rich human-readable message). */
  freeFormText: string;
  /** Positional params for the owner's approved template (outside-window path). */
  templateParams?: string[];
}

export type SendOutcome =
  | { sent: 'free_form'; messageId?: string }
  | { sent: 'template'; messageId?: string }
  | { sent: 'skipped'; reason: 'disabled' | 'no_template' };

/**
 * Window-aware sender for business-initiated transactional messages to a
 * customer. Inside the 24h window → free-form text (unchanged behaviour).
 * Outside it → an owner-approved template IF the owner enabled outside-window
 * sending AND mapped this event to a template; otherwise we skip (we never
 * attempt a free-form send Meta would reject).
 *
 * This is owner-gated and OFF by default: a business that hasn't opted in keeps
 * exactly today's behaviour (free-form inside window, nothing outside).
 */
@Injectable()
export class OutboundNotificationService {
  private readonly logger = new Logger(OutboundNotificationService.name);

  constructor(
    private readonly sender: WhatsappSenderService,
    private readonly prisma: PrismaService,
    private readonly window: ConversationWindowService,
    private readonly credResolver: WhatsappCredentialResolver,
    private readonly templates: TemplatesService,
  ) {}

  async sendCustomerTransactional(
    params: SendCustomerTransactionalParams,
  ): Promise<SendOutcome> {
    const { businessId, customerPhone, event, freeFormText, templateParams } =
      params;
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: params.conversationId, businessId, customerPhone, channel: 'WHATSAPP' },
      select: { phoneNumberId: true },
    });
    if (!conversation?.phoneNumberId) return { sent: 'skipped', reason: 'disabled' };
    const ctx = params.ctx?.phoneNumberId === conversation.phoneNumberId
      ? params.ctx : await this.sender.getTenantContextForNumber(conversation.phoneNumberId, businessId);

    // Inside the window → normal free-form text.
    if (await this.window.isOpen(ctx.phoneNumberId, customerPhone)) {
      const res = await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        customerPhone,
        { type: 'text', body: freeFormText },
        { ctx, businessId, purpose: 'proactive' },
      );
      return { sent: 'free_form', messageId: messageIdOf(res) };
    }

    // Outside the window → only an owner-approved template is allowed.
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { outsideWindowTemplatesEnabled: true, eventTemplates: true },
    });

    if (!biz?.outsideWindowTemplatesEnabled) {
      this.logger.log(
        `[outside-window] ${event} → ${customerPhone} skipped: templates disabled for business ${businessId}`,
      );
      return { sent: 'skipped', reason: 'disabled' };
    }

    const mapping = readEventTemplate(biz.eventTemplates, event);
    if (!mapping?.templateName) {
      this.logger.log(
        `[outside-window] ${event} → ${customerPhone} skipped: no template mapped for business ${businessId}`,
      );
      return { sent: 'skipped', reason: 'no_template' };
    }

    const components =
      templateParams && templateParams.length > 0
        ? [
            {
              type: 'body',
              parameters: templateParams.map((text) => ({
                type: 'text',
                text,
              })),
            },
          ]
        : undefined;

    // Stage 4: per-number language overrides the business-level mapping when the
    // PhoneNumber has an explicit (non-auto) language set. This ensures a
    // template sent from the Spanish line uses the Spanish template variant.
    let templateLang = mapping.language ?? 'en_US';
    const resolved = await this.credResolver.resolveByPhoneNumberId(ctx.phoneNumberId);
    if (resolved?.config?.language && resolved.config.language !== 'auto') {
      templateLang = resolved.config.language;
    }

    // Use the existing tenant template cache (60 seconds, invalidated by template
    // webhooks). A configured name alone is not evidence of Meta approval.
    const available = await this.templates.listTemplates(businessId);
    if (!available.data.some((template) => template.name === mapping.templateName &&
      template.language === templateLang && template.status === 'APPROVED')) {
      return { sent: 'skipped', reason: 'no_template' };
    }

    const res = await this.sender.sendMessageRateLimited(
      ctx.phoneNumberId,
      customerPhone,
      {
        type: 'template',
        templateName: mapping.templateName,
        language: templateLang,
        components,
      },
      { ctx, businessId, purpose: 'proactive' },
    );
    this.logger.log(
      `[outside-window] ${event} → ${customerPhone} sent via template "${mapping.templateName}"`,
    );
    return { sent: 'template', messageId: messageIdOf(res) };
  }
}

function readEventTemplate(
  raw: unknown,
  event: TransactionalEvent,
): EventTemplateMapping | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const map = raw as Record<string, EventTemplateMapping>;
  return map[event];
}

function messageIdOf(
  res: { messageId: string } | { queued: true },
): string | undefined {
  return 'messageId' in res ? res.messageId : undefined;
}
