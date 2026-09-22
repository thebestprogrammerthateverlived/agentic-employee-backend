import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../../common/config/env.config';
import { PrismaService } from '../../common/services/prisma.service';
import { MetaGraphService } from '../meta-graph.service';
import { OnboardingService } from '../onboarding.service';
import { TemplatesService } from '../templates/templates.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationType } from '../../notifications/dto/notification-type.enum';
import type { MigrationCompletePayload } from '../../notifications/templates/migration-complete';
import type { MigrationTemplatesReportPayload } from '../../notifications/templates/migration-templates-report';

export type MigrationCase = 'MPS' | 'SHARED_WABA';

export interface DetectResult {
  case: MigrationCase;
  currentPartners: Array<{ appId: string; name?: string }>;
}

export interface TemplateReport {
  total: number;
  survived: number;
  inReview: number;
  rejected: number;
  rejectedNames: string[];
}

@Injectable()
export class MigrationService {
  private readonly logger = new Logger(MigrationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly meta: MetaGraphService,
    private readonly onboarding: OnboardingService,
    private readonly templates: TemplatesService,
    private readonly notifications: NotificationsService,
  ) {}

  private guardEnabled(): void {
    if (!this.config.get('MIGRATION_ENABLED')) {
      throw new ServiceUnavailableException(
        'Migration is not enabled. Set MIGRATION_ENABLED=true once Meta prerequisites are met.',
      );
    }
  }

  private getPlatformToken(): string {
    const token = this.config.get('META_PLATFORM_TOKEN', { infer: true });
    if (!token) {
      throw new ServiceUnavailableException(
        'META_PLATFORM_TOKEN is not configured. A System User Access Token with ' +
          'whatsapp_business_management advanced access is required for migration.',
      );
    }
    return token;
  }

  async detectMigrationCase(wabaId: string): Promise<DetectResult> {
    this.guardEnabled();
    const platformToken = this.getPlatformToken();
    const appId = this.config.get('META_APP_ID', { infer: true });

    const solutions = await this.meta.getWabaSolutions(wabaId, platformToken);
    const partners = (solutions.data ?? []).map((s) => ({
      appId: s.app.id,
      name: s.app.name,
    }));

    const hasOtherPartners = partners.some((p) => p.appId !== appId);

    return {
      case: hasOtherPartners ? 'MPS' : 'SHARED_WABA',
      currentPartners: partners,
    };
  }

  async startMigration(
    businessId: string,
    dto: { wabaId: string; sourceProvider?: string },
  ) {
    this.guardEnabled();

    const existing = await this.prisma.migrationAttempt.findFirst({
      where: {
        businessId,
        status: { notIn: ['completed', 'failed'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) {
      throw new ConflictException(
        'An active migration is already in progress. Complete or cancel it before starting a new one.',
      );
    }

    const detected = await this.detectMigrationCase(dto.wabaId);

    const [attempt] = await this.prisma.$transaction([
      this.prisma.migrationAttempt.create({
        data: {
          businessId,
          migrationCase: detected.case,
          sourceWabaId: dto.wabaId,
          sourceProvider: dto.sourceProvider ?? null,
          solutionsList: detected.currentPartners as any,
          status: 'pending',
        },
      }),
      this.prisma.business.update({
        where: { id: businessId },
        data: { onboardingPath: 'MIGRATION' },
      }),
    ]);

    if (detected.case === 'MPS') {
      const platformToken = this.getPlatformToken();
      const appId = this.config.get('META_APP_ID', { infer: true });
      if (!appId) {
        throw new ServiceUnavailableException('META_APP_ID is not configured.');
      }
      const { migrationIntentId } = await this.meta.setSolutionMigrationIntent(
        dto.wabaId,
        appId,
        platformToken,
      );
      await this.prisma.migrationAttempt.update({
        where: { id: attempt.id },
        data: {
          migrationIntentId,
          status: 'intent_set',
        },
      });
      this.logger.log(
        `Migration intent set for business=${businessId} waba=${dto.wabaId} intent=${migrationIntentId}`,
      );
    } else {
      await this.prisma.migrationAttempt.update({
        where: { id: attempt.id },
        data: { status: 'intent_set' },
      });
      this.logger.log(
        `Shared-WABA migration started for business=${businessId} waba=${dto.wabaId} (no intent needed)`,
      );
    }

    return this.prisma.migrationAttempt.findUniqueOrThrow({
      where: { id: attempt.id },
    });
  }

  async confirm2sv(businessId: string, attemptId: string): Promise<void> {
    const attempt = await this.loadAttempt(businessId, attemptId);
    if (attempt.twoSvDisabledConfirmedAt) return;

    await this.prisma.migrationAttempt.update({
      where: { id: attemptId },
      data: {
        twoSvDisabledConfirmedAt: new Date(),
        status: 'es_waiting',
      },
    });
  }

  async completeMigrationExchange(
    businessId: string,
    attemptId: string,
    dto: { code: string; phoneNumberId?: string; wabaId: string; mode?: string },
  ) {
    const attempt = await this.loadAttempt(businessId, attemptId);
    if (attempt.onboardingAttemptId) {
      throw new BadRequestException('Exchange already completed for this migration attempt.');
    }

    await this.prisma.migrationAttempt.update({
      where: { id: attemptId },
      data: { status: 'onboarding' },
    });

    try {
      const result = await this.onboarding.exchange(businessId, {
        ...dto,
        mode: dto.mode ?? 'full_migration',
      });

      await this.prisma.migrationAttempt.update({
        where: { id: attemptId },
        data: { onboardingAttemptId: result.attemptId || null },
      });

      return result;
    } catch (err) {
      await this.prisma.migrationAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'failed',
          lastError: err instanceof Error ? err.message : 'Exchange failed',
        },
      });
      throw err;
    }
  }

  async reconcileTemplates(
    businessId: string,
    attemptId: string,
  ): Promise<TemplateReport> {
    await this.loadAttempt(businessId, attemptId);

    await this.templates.invalidateListCache(businessId);
    const { data: allTemplates } = await this.templates.listTemplates(businessId);

    const survived = allTemplates.filter((t) => t.status === 'APPROVED');
    const inReview = allTemplates.filter(
      (t) => t.status === 'IN_REVIEW' || t.status === 'PENDING',
    );
    const rejected = allTemplates.filter((t) => t.status === 'REJECTED');

    const report: TemplateReport = {
      total: allTemplates.length,
      survived: survived.length,
      inReview: inReview.length,
      rejected: rejected.length,
      rejectedNames: rejected.map((t) => t.name),
    };

    await this.prisma.migrationAttempt.update({
      where: { id: attemptId },
      data: {
        templateReport: report as any,
        status: 'templates_checked',
      },
    });

    await this.notifications.send(
      businessId,
      NotificationType.MIGRATION_TEMPLATES_REPORT,
      null,
      {
        total: report.total,
        survived: report.survived,
        inReview: report.inReview,
        rejected: report.rejected,
        rejectedNames: report.rejectedNames,
      } as MigrationTemplatesReportPayload,
    );

    return report;
  }

  async confirmBilling(businessId: string, attemptId: string): Promise<void> {
    const attempt = await this.loadAttempt(businessId, attemptId);

    await this.prisma.migrationAttempt.update({
      where: { id: attemptId },
      data: {
        billingConfirmedAt: new Date(),
        status: 'completed',
        completedAt: new Date(),
      },
    });

    if (attempt.sourceProvider) {
      await this.prisma.business.update({
        where: { id: businessId },
        data: { migratedFromProvider: attempt.sourceProvider },
      });
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { ownerPhone: true },
    });

    await this.notifications.send(
      businessId,
      NotificationType.MIGRATION_COMPLETE,
      null,
      {
        phoneNumber: business?.ownerPhone ?? 'your number',
        sourceProvider: attempt.sourceProvider ?? undefined,
      } as MigrationCompletePayload,
    );

    this.logger.log(
      `Migration completed for business=${businessId} from=${attempt.sourceProvider ?? 'unknown'}`,
    );
  }

  async getMigrationStatus(businessId: string) {
    const attempt = await this.prisma.migrationAttempt.findFirst({
      where: { businessId },
      orderBy: { createdAt: 'desc' },
    });
    return attempt ?? null;
  }

  private async loadAttempt(businessId: string, attemptId: string) {
    const attempt = await this.prisma.migrationAttempt.findUnique({
      where: { id: attemptId },
    });
    if (!attempt || attempt.businessId !== businessId) {
      throw new BadRequestException('Migration attempt not found.');
    }
    if (attempt.status === 'failed' || attempt.status === 'completed') {
      throw new BadRequestException(
        `Migration attempt is already ${attempt.status}. Start a new one if needed.`,
      );
    }
    return attempt;
  }
}
