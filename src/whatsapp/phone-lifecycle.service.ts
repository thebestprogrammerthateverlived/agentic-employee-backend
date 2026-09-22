import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/dto/notification-type.enum';
import { MetaGraphService, type MetaPhoneNumberInfo } from './meta-graph.service';

interface QualityUpdatePayload {
  displayPhoneNumber: string;
  event: string;
  currentLimit?: string;
}

interface NameUpdatePayload {
  displayPhoneNumber: string;
  decision: string;
  requestedVerifiedName: string;
  rejectionReason?: string;
}

interface CapabilityUpdatePayload {
  maxPhoneNumbersPerWaba?: number;
  maxDailyConversationPerPhone?: number;
}

interface AccountReviewPayload {
  decision: string;
}

@Injectable()
export class PhoneLifecycleService {
  private readonly logger = new Logger(PhoneLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly meta: MetaGraphService,
  ) {}

  // ---- Webhook handlers (6.2) ----

  async applyQualityUpdate(
    wabaId: string,
    payload: QualityUpdatePayload,
  ): Promise<void> {
    const resolved = await this.resolveByDisplayPhone(
      wabaId,
      payload.displayPhoneNumber,
    );
    if (!resolved) {
      this.logger.warn(
        `quality update for unknown phone ${payload.displayPhoneNumber} on waba=${wabaId}`,
      );
      return;
    }

    const current = await this.prisma.phoneNumber.findUnique({
      where: { id: resolved.phoneNumberRowId },
      select: { qualityRating: true },
    });

    const previousRating = current?.qualityRating ?? 'UNKNOWN';
    const newRating = this.mapQualityEvent(payload.event);

    await this.prisma.phoneNumber.update({
      where: { id: resolved.phoneNumberRowId },
      data: { qualityRating: newRating },
    });

    if (this.isQualityDegraded(previousRating, newRating)) {
      await this.notifications.send(
        resolved.businessId,
        NotificationType.QUALITY_DEGRADED,
        null,
        {
          phoneNumber: payload.displayPhoneNumber,
          previousRating,
          newRating,
          currentLimit: payload.currentLimit,
        },
      );
    }
  }

  async applyNameUpdate(
    wabaId: string,
    payload: NameUpdatePayload,
  ): Promise<void> {
    const resolved = await this.resolveByDisplayPhone(
      wabaId,
      payload.displayPhoneNumber,
    );
    if (!resolved) {
      this.logger.warn(
        `name update for unknown phone ${payload.displayPhoneNumber} on waba=${wabaId}`,
      );
      return;
    }

    const data: Record<string, unknown> = {
      nameReviewStatus: payload.decision,
    };
    if (payload.decision === 'APPROVED') {
      data.displayName = payload.requestedVerifiedName;
    }

    await this.prisma.phoneNumber.update({
      where: { id: resolved.phoneNumberRowId },
      data,
    });

    if (payload.decision === 'REJECTED') {
      await this.notifications.send(
        resolved.businessId,
        NotificationType.NAME_REJECTED,
        null,
        {
          phoneNumber: payload.displayPhoneNumber,
          requestedName: payload.requestedVerifiedName,
          rejectionReason: payload.rejectionReason,
        },
      );
    }
  }

  async applyCapabilityUpdate(
    wabaId: string,
    payload: CapabilityUpdatePayload,
  ): Promise<void> {
    const wa = await this.prisma.whatsappAccount.findUnique({
      where: { wabaId },
      select: {
        id: true,
        businessId: true,
        maxPhoneNumbers: true,
        maxDailyConversationPerPhone: true,
      },
    });
    if (!wa) {
      this.logger.warn(`capability update for unknown waba=${wabaId}`);
      return;
    }

    const changes: string[] = [];
    const data: Record<string, unknown> = {};

    if (
      payload.maxPhoneNumbersPerWaba !== undefined &&
      payload.maxPhoneNumbersPerWaba !== wa.maxPhoneNumbers
    ) {
      changes.push(
        `Phone number limit: ${wa.maxPhoneNumbers} → ${payload.maxPhoneNumbersPerWaba}`,
      );
      data.maxPhoneNumbers = payload.maxPhoneNumbersPerWaba;
    }

    if (
      payload.maxDailyConversationPerPhone !== undefined &&
      payload.maxDailyConversationPerPhone !== wa.maxDailyConversationPerPhone
    ) {
      changes.push(
        `Daily conversation limit: ${wa.maxDailyConversationPerPhone ?? 'unset'} → ${payload.maxDailyConversationPerPhone}`,
      );
      data.maxDailyConversationPerPhone = payload.maxDailyConversationPerPhone;
    }

    if (Object.keys(data).length === 0) return;

    await this.prisma.whatsappAccount.update({
      where: { id: wa.id },
      data,
    });

    await this.notifications.send(
      wa.businessId,
      NotificationType.CAPABILITY_CHANGED,
      null,
      { change: changes.join('; ') },
    );
  }

  async applyAccountReviewUpdate(
    wabaId: string,
    payload: AccountReviewPayload,
  ): Promise<void> {
    const wa = await this.prisma.whatsappAccount.findUnique({
      where: { wabaId },
      select: { id: true, businessId: true },
    });
    if (!wa) {
      this.logger.warn(`account review update for unknown waba=${wabaId}`);
      return;
    }

    await this.prisma.whatsappAccount.update({
      where: { id: wa.id },
      data: { accountReviewStatus: payload.decision },
    });

    if (payload.decision === 'REJECTED') {
      await this.notifications.send(
        wa.businessId,
        NotificationType.ACCOUNT_REVIEW_REJECTED,
        null,
        { wabaId },
      );
    }
  }

  // ---- Reconciliation helpers (6.3) ----

  async reconcilePhoneNumber(
    phoneNumberRowId: string,
    phoneNumberId: string,
    accessToken: string,
  ): Promise<{ drifts: string[] }> {
    let info: MetaPhoneNumberInfo;
    try {
      info = await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
    } catch (err) {
      this.logger.warn(
        `reconcile fetch failed for pn=${phoneNumberId}: ${(err as Error).message}`,
      );
      return { drifts: [] };
    }

    const current = await this.prisma.phoneNumber.findUnique({
      where: { id: phoneNumberRowId },
      select: {
        qualityRating: true,
        status: true,
        throughputLevel: true,
        platformType: true,
        isOnBizApp: true,
        codeVerificationStatus: true,
      },
    });
    if (!current) return { drifts: [] };

    const drifts: string[] = [];
    const data: Record<string, unknown> = {};

    if (info.quality_rating && info.quality_rating !== current.qualityRating) {
      drifts.push(`qualityRating: ${current.qualityRating} → ${info.quality_rating}`);
      data.qualityRating = info.quality_rating;
    }
    if (info.status && info.status !== current.status) {
      drifts.push(`status: ${current.status} → ${info.status}`);
      data.status = info.status;
    }
    if (info.throughput?.level && info.throughput.level !== current.throughputLevel) {
      drifts.push(`throughputLevel: ${current.throughputLevel} → ${info.throughput.level}`);
      data.throughputLevel = info.throughput.level;
    }
    if (info.platform_type && info.platform_type !== current.platformType) {
      drifts.push(`platformType: ${current.platformType} → ${info.platform_type}`);
      data.platformType = info.platform_type;
    }
    if (info.is_on_biz_app !== undefined && info.is_on_biz_app !== current.isOnBizApp) {
      drifts.push(`isOnBizApp: ${current.isOnBizApp} → ${info.is_on_biz_app}`);
      data.isOnBizApp = info.is_on_biz_app;
    }
    if (
      info.code_verification_status &&
      info.code_verification_status !== current.codeVerificationStatus
    ) {
      drifts.push(
        `codeVerificationStatus: ${current.codeVerificationStatus} → ${info.code_verification_status}`,
      );
      data.codeVerificationStatus = info.code_verification_status;
    }

    data.lastReconciledAt = new Date();
    await this.prisma.phoneNumber.update({
      where: { id: phoneNumberRowId },
      data,
    });

    return { drifts };
  }

  async reconcileSubscription(
    wabaId: string,
    accessToken: string,
  ): Promise<{ subscribed: boolean }> {
    try {
      const result = await this.meta.listSubscribedApps({
        wabaId,
        accessToken,
      });
      return { subscribed: (result.data?.length ?? 0) > 0 };
    } catch (err) {
      this.logger.warn(
        `subscription check failed for waba=${wabaId}: ${(err as Error).message}`,
      );
      return { subscribed: false };
    }
  }

  async verifyToken(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<{ valid: boolean; error?: string }> {
    try {
      await this.meta.getPhoneNumberInfo(phoneNumberId, accessToken);
      return { valid: true };
    } catch (err) {
      const message = (err as Error).message ?? '';
      const isAuthError =
        message.includes('401') ||
        message.includes('403') ||
        message.includes('190') ||
        message.includes('access token');
      if (isAuthError) {
        return { valid: false, error: message };
      }
      return { valid: true };
    }
  }

  // ---- Private helpers ----

  private async resolveByDisplayPhone(
    wabaId: string,
    displayPhone: string,
  ): Promise<{ phoneNumberRowId: string; businessId: string } | null> {
    const pn = await this.prisma.phoneNumber.findFirst({
      where: {
        displayPhone,
        whatsappAccount: { wabaId },
      },
      select: {
        id: true,
        whatsappAccount: { select: { businessId: true } },
      },
    });
    if (!pn) return null;
    return {
      phoneNumberRowId: pn.id,
      businessId: pn.whatsappAccount.businessId,
    };
  }

  private mapQualityEvent(event: string): string {
    switch (event) {
      case 'FLAGGED':
        return 'FLAGGED';
      case 'UNFLAGGED':
        return 'GREEN';
      default:
        return event;
    }
  }

  private isQualityDegraded(prev: string, next: string): boolean {
    const order: Record<string, number> = {
      GREEN: 0,
      YELLOW: 1,
      RED: 2,
      FLAGGED: 3,
    };
    const prevRank = order[prev] ?? -1;
    const nextRank = order[next] ?? -1;
    return nextRank > prevRank && nextRank >= 1;
  }
}
