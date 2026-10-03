import { Injectable, Logger } from '@nestjs/common';

import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/dto/notification-type.enum';
import { TemplatesService } from './templates/templates.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';

interface QualityUpdatePayload {
  previous_quality_score?: string;
  new_quality_score?: string;
  message_template_id?: number | string;
  message_template_name?: string;
  message_template_language?: string;
}

interface StatusUpdatePayload {
  event?: 'REJECTED' | 'APPROVED' | 'PAUSED' | 'FLAGGED';
  message_template_id?: number | string;
  message_template_name?: string;
  message_template_language?: string;
  reason?: string;
}

/**
 * Handles WhatsApp template lifecycle events — quality degradation, rejection,
 * pausing. Notifies owners and suggests recovery fixes where possible. Stage 7.
 */
@Injectable()
export class TemplateGuardrailsService {
  private readonly logger = new Logger(TemplateGuardrailsService.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly templates: TemplatesService,
    private readonly credResolver: WhatsappCredentialResolver,
  ) {}

  /**
   * Handle template quality score changes. Notify the owner when quality
   * degrades (GREEN→YELLOW, GREEN→RED, any→FLAGGED).
   */
  async handleQualityUpdate(
    wabaId: string,
    payload: QualityUpdatePayload,
  ): Promise<void> {
    const previous = payload.previous_quality_score?.toUpperCase() ?? 'UNKNOWN';
    const current = payload.new_quality_score?.toUpperCase() ?? 'UNKNOWN';
    const templateName = payload.message_template_name ?? 'Unknown template';
    const templateLang = payload.message_template_language ?? '';

    this.logger.log(
      `Template quality update: ${templateName} (${templateLang}) ${previous}→${current}`,
    );

    // Degradation = GREEN→YELLOW/RED, or anything→FLAGGED
    const isDegradation =
      (previous === 'GREEN' && (current === 'YELLOW' || current === 'RED')) ||
      current === 'FLAGGED';

    if (!isDegradation) {
      this.logger.debug(`Quality change ${previous}→${current} is not a degradation — skipping notification`);
      return;
    }

    const business = await this.credResolver.findBusinessByWabaId(wabaId);
    if (!business) {
      this.logger.warn(`Cannot notify — WABA ${wabaId} not found`);
      return;
    }

    await this.notifications.send(
      business.businessId,
      NotificationType.TEMPLATE_QUALITY_DEGRADED,
      null, // Use business prefs
      {
        templateName,
        language: templateLang,
        previousQuality: previous,
        newQuality: current,
      },
    );

    this.logger.log(
      `Sent TEMPLATE_QUALITY_DEGRADED notification for business=${business.businessId}`,
    );
  }

  /**
   * Handle template status changes. On REJECTED: bust cache + notify with
   * recovery suggestions. On PAUSED: notify with re-submission guidance.
   * On APPROVED: log success (no notification).
   */
  async handleStatusUpdate(
    wabaId: string,
    payload: StatusUpdatePayload,
  ): Promise<void> {
    const event = payload.event ?? 'UNKNOWN';
    const templateName = payload.message_template_name ?? 'Unknown template';
    const templateLang = payload.message_template_language ?? '';
    const reason = payload.reason ?? 'No reason provided by Meta';

    this.logger.log(
      `Template status update: ${templateName} (${templateLang}) event=${event}`,
    );

    const business = await this.credResolver.findBusinessByWabaId(wabaId);
    if (!business) {
      this.logger.warn(`Cannot notify — WABA ${wabaId} not found`);
      return;
    }

    if (event === 'REJECTED') {
      // Bust the cache so the rejected template no longer appears in the dashboard list
      await this.templates.invalidateListCache(business.businessId);

      const { suggestion, canAutoFix } = this.autoRecoverTemplate(
        business.businessId,
        templateName,
        reason,
      );

      await this.notifications.send(
        business.businessId,
        NotificationType.TEMPLATE_REJECTED,
        null,
        {
          templateName,
          language: templateLang,
          reason,
          suggestion,
          canAutoFix,
        },
      );

      this.logger.log(
        `Sent TEMPLATE_REJECTED notification for business=${business.businessId}`,
      );
    } else if (event === 'PAUSED') {
      await this.notifications.send(
        business.businessId,
        NotificationType.TEMPLATE_PAUSED,
        null,
        {
          templateName,
          language: templateLang,
          reason,
        },
      );

      this.logger.log(
        `Sent TEMPLATE_PAUSED notification for business=${business.businessId}`,
      );
    } else if (event === 'APPROVED') {
      this.logger.log(
        `Template approved: ${templateName} for business=${business.businessId} — no notification needed`,
      );
    } else if (event === 'FLAGGED') {
      // FLAGGED is a quality event, not a status event in most cases, but Meta
      // may send it here too. Log it.
      this.logger.warn(
        `Template flagged: ${templateName} for business=${business.businessId}`,
      );
    }
  }

  /**
   * Suggest fixes for common template rejection reasons. We SUGGEST but never
   * auto-submit (too risky — a wrong template could burn credibility with Meta).
   * Returns { suggestion, canAutoFix: false }.
   */
  autoRecoverTemplate(
    _businessId: string,
    _templateName: string,
    rejectionReason: string,
  ): { suggestion: string; canAutoFix: boolean } {
    const reasonLower = rejectionReason.toLowerCase();

    if (reasonLower.includes('opt-out') || reasonLower.includes('unsubscribe')) {
      return {
        suggestion:
          'Add an opt-out instruction to your template body, e.g., "Reply STOP to unsubscribe."',
        canAutoFix: false,
      };
    }

    if (reasonLower.includes('url') && reasonLower.includes('body')) {
      return {
        suggestion:
          'Move the URL from the template body to a call-to-action button. WhatsApp requires URLs to be in buttons, not plain text.',
        canAutoFix: false,
      };
    }

    if (
      reasonLower.includes('phone') &&
      (reasonLower.includes('body') || reasonLower.includes('number'))
    ) {
      return {
        suggestion:
          'Move the phone number from the template body to a call-to-action button with type PHONE_NUMBER.',
        canAutoFix: false,
      };
    }

    if (reasonLower.includes('personal') || reasonLower.includes('sensitive')) {
      return {
        suggestion:
          'Remove any personal or sensitive information from the template. Use variables {{1}}, {{2}} for customer-specific data instead.',
        canAutoFix: false,
      };
    }

    if (reasonLower.includes('spam') || reasonLower.includes('promotional')) {
      return {
        suggestion:
          'Ensure your template is transactional (order updates, shipping, receipts) rather than promotional. Marketing messages have stricter rules.',
        canAutoFix: false,
      };
    }

    // Fallback for unknown reasons
    return {
      suggestion:
        'Review Meta\'s template guidelines: https://developers.facebook.com/docs/whatsapp/message-templates/guidelines',
      canAutoFix: false,
    };
  }
}
