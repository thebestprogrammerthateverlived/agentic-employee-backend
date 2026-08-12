import { Injectable, NotFoundException } from '@nestjs/common';

import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { CAPABILITIES } from './capabilities';
import type { UpsertActionDto, UpsertIntegrationDto } from './dto/merchant-integration.dto';
import { MerchantActionService } from './merchant-action.service';

/**
 * Seller-facing configuration of the merchant integration.
 *
 * The credential is write-only across this boundary: it goes in as plaintext,
 * is stored encrypted, and no read path ever returns it. `hasCredential` is the
 * only thing the dashboard learns, which is enough to render "connected" without
 * ever putting a merchant's API key back on a wire.
 */
@Injectable()
export class MerchantIntegrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly actions: MerchantActionService,
  ) {}

  /** The rulebook itself — what a merchant *could* connect. Drives the mapping UI. */
  listCapabilities() {
    return CAPABILITIES.map((c) => ({
      name: c.name,
      description: c.description,
      returnsList: c.returnsList,
      mutates: c.mutates,
      requiresCustomer: c.requiresCustomer,
      /** Field names we normalise their response into; the mapping targets these. */
      outputFields: c.output,
    }));
  }

  async get(businessId: string) {
    const integration = await this.prisma.merchantIntegration.findUnique({
      where: { businessId },
      include: { actions: { orderBy: { capability: 'asc' } } },
    });
    if (!integration) return null;

    const { credentialEnc, ...rest } = integration;
    return {
      ...rest,
      hasCredential: !!credentialEnc,
      liveCapabilities: await this.actions.enabledCapabilities(businessId),
    };
  }

  async upsert(businessId: string, dto: UpsertIntegrationDto) {
    const data = {
      baseUrl: dto.baseUrl.replace(/\/+$/, ''),
      ...(dto.authType !== undefined ? { authType: dto.authType } : {}),
      ...(dto.authHeaderName !== undefined ? { authHeaderName: dto.authHeaderName || null } : {}),
      ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
      ...(dto.readOnly !== undefined ? { readOnly: dto.readOnly } : {}),
      ...(dto.timeoutMs !== undefined ? { timeoutMs: dto.timeoutMs } : {}),
      // Only overwrite the stored secret when a new one was actually supplied —
      // otherwise saving any other setting would silently wipe it.
      ...(dto.credential ? { credentialEnc: this.encryption.encrypt(dto.credential) } : {}),
    };

    await this.prisma.merchantIntegration.upsert({
      where: { businessId },
      create: { businessId, ...data },
      update: {
        ...data,
        // Any settings change clears a tripped breaker: the seller has probably
        // just fixed the thing that broke it.
        consecutiveFailures: 0,
        openedUntil: null,
      },
    });
    return this.get(businessId);
  }

  async upsertAction(businessId: string, dto: UpsertActionDto) {
    const integration = await this.prisma.merchantIntegration.findUnique({
      where: { businessId },
      select: { id: true },
    });
    if (!integration) {
      throw new NotFoundException('Connect your website first, then map what it can do.');
    }

    // Prisma models a nullable Json column as `DbNull` rather than `null` — a
    // plain null there means "JSON null", which is a different value. Clearing a
    // template has to say DbNull or the column keeps its old contents.
    const data = {
      method: dto.method ?? 'GET',
      path: dto.path,
      bodyTemplate: dto.bodyTemplate ? (dto.bodyTemplate as object) : Prisma.DbNull,
      resultPath: dto.resultPath ?? null,
      responseMap: dto.responseMap ? (dto.responseMap as object) : Prisma.DbNull,
      ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
    };

    await this.prisma.merchantAction.upsert({
      where: {
        integrationId_capability: { integrationId: integration.id, capability: dto.capability },
      },
      create: { integrationId: integration.id, capability: dto.capability, ...data },
      update: data,
    });
    return this.get(businessId);
  }

  async removeAction(businessId: string, capability: string) {
    const integration = await this.prisma.merchantIntegration.findUnique({
      where: { businessId },
      select: { id: true },
    });
    if (!integration) throw new NotFoundException('No website connected.');

    await this.prisma.merchantAction.deleteMany({
      where: { integrationId: integration.id, capability },
    });
    return this.get(businessId);
  }

  /**
   * Run one capability with sample arguments, so a seller can prove the mapping
   * works before a customer discovers it doesn't. Goes through the same
   * `invoke()` as the agent — a test that took a different path would be worth
   * very little.
   */
  async testAction(businessId: string, capability: string, args: Record<string, unknown>) {
    const result = await this.actions.invoke(capability, args, {
      businessId,
      // Stand-in identity so customer-scoped capabilities are testable at all.
      // Safe because this route is behind the seller's own JWT — they are asking
      // their own system about their own test user.
      customerRef: 'test-customer',
    });
    return result.ok
      ? { ok: true as const, sample: result.data }
      : { ok: false as const, reason: result.reason };
  }

  /** Recent calls — the audit trail, newest first. */
  async recentLogs(businessId: string, limit = 25) {
    const integration = await this.prisma.merchantIntegration.findUnique({
      where: { businessId },
      select: { id: true },
    });
    if (!integration) return [];

    return this.prisma.merchantActionLog.findMany({
      where: { integrationId: integration.id },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
      select: {
        capability: true,
        ok: true,
        statusCode: true,
        durationMs: true,
        error: true,
        args: true,
        createdAt: true,
      },
    });
  }
}
