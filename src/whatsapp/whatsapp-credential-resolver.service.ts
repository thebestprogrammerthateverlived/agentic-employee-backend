import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';

export interface WhatsappCredentials {
  phoneNumberId: string;
  token: string;
  wabaId: string;
  connectionMode: string | null;
  whatsappAccountId?: string;
  phoneNumberRowId?: string;
}

export interface WhatsappStatusInfo {
  phoneNumberId: string | null;
  tokenEnc: string | null;
  wabaId: string | null;
  displayPhone: string | null;
  displayName: string | null;
  connectionMode: string | null;
  businessPortfolioId: string | null;
}

export interface PhoneNumberConfig {
  language: string;
  greeting: string | null;
  tone: string | null;
  customInstructions: string | null;
  connectionMode: string | null;
}

export interface ResolvedTenant {
  businessId: string;
  phoneNumberId: string;
  whatsappAccountId?: string;
  phoneNumberRowId?: string;
  config?: PhoneNumberConfig;
}

@Injectable()
export class WhatsappCredentialResolver {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly encryption: EncryptionService,
  ) {}

  private get useNewSchema(): boolean {
    return this.config.get('PHONE_NUMBER_SCHEMA_ENABLED', { infer: true }) === true;
  }

  async resolveByPhoneNumberId(
    phoneNumberId: string,
  ): Promise<ResolvedTenant | null> {
    if (this.useNewSchema) {
      const pn = await this.prisma.phoneNumber.findUnique({
        where: { phoneNumberId },
        select: {
          id: true,
          whatsappAccountId: true,
          isPrimary: true,
          language: true,
          greeting: true,
          tone: true,
          customInstructions: true,
          whatsappAccount: {
            select: { businessId: true, connectionMode: true },
          },
        },
      });
      if (pn) {
        // Historical numbers remain manageable but cannot receive or send AI messages.
        if (!pn.isPrimary) return null;
        return {
          businessId: pn.whatsappAccount.businessId,
          phoneNumberId,
          whatsappAccountId: pn.whatsappAccountId,
          phoneNumberRowId: pn.id,
          config: {
            language: pn.language,
            greeting: pn.greeting,
            tone: pn.tone,
            customInstructions: pn.customInstructions,
            connectionMode: pn.whatsappAccount.connectionMode ?? null,
          },
        };
      }
    }

    const biz = await this.prisma.business.findUnique({
      where: { whatsappPhoneNumberId: phoneNumberId },
      select: { id: true },
    });
    if (biz) {
      return { businessId: biz.id, phoneNumberId };
    }
    return null;
  }

  async getCredentialsForBusiness(
    businessId: string,
  ): Promise<WhatsappCredentials | null> {
    if (this.useNewSchema) {
      const wa = await this.prisma.whatsappAccount.findFirst({
        where: { businessId },
        include: {
          phoneNumbers: { where: { isPrimary: true }, take: 1 },
        },
      });
      if (wa && wa.phoneNumbers.length > 0) {
        return {
          phoneNumberId: wa.phoneNumbers[0].phoneNumberId,
          token: this.encryption.decrypt(wa.tokenEnc),
          wabaId: wa.wabaId,
          connectionMode: wa.connectionMode ?? null,
          whatsappAccountId: wa.id,
          phoneNumberRowId: wa.phoneNumbers[0].id,
        };
      }
    }

    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        whatsappPhoneNumberId: true,
        whatsappTokenEnc: true,
        whatsappWabaId: true,
        whatsappConnectionMode: true,
      },
    });
    if (!biz?.whatsappPhoneNumberId || !biz.whatsappTokenEnc || !biz.whatsappWabaId) {
      return null;
    }
    return {
      phoneNumberId: biz.whatsappPhoneNumberId,
      token: this.encryption.decrypt(biz.whatsappTokenEnc),
      wabaId: biz.whatsappWabaId,
      connectionMode: biz.whatsappConnectionMode ?? null,
    };
  }

  async getCredentialsForPhoneNumber(
    phoneNumberId: string,
    expectedBusinessId?: string,
  ): Promise<WhatsappCredentials | null> {
    if (this.useNewSchema) {
      const pn = await this.prisma.phoneNumber.findUnique({
        where: {
          phoneNumberId,
          ...(expectedBusinessId ? { whatsappAccount: { businessId: expectedBusinessId } } : {}),
        },
        select: {
          id: true,
          whatsappAccountId: true,
          isPrimary: true,
          whatsappAccount: {
            select: { id: true, wabaId: true, tokenEnc: true, connectionMode: true },
          },
        },
      });
      if (pn) {
        // Historical numbers remain manageable but cannot receive or send AI messages.
        if (!pn.isPrimary) return null;
        return {
          phoneNumberId,
          token: this.encryption.decrypt(pn.whatsappAccount.tokenEnc),
          wabaId: pn.whatsappAccount.wabaId,
          connectionMode: pn.whatsappAccount.connectionMode ?? null,
          whatsappAccountId: pn.whatsappAccount.id,
          phoneNumberRowId: pn.id,
        };
      }
    }
    const biz = await this.prisma.business.findUnique({
      where: {
        whatsappPhoneNumberId: phoneNumberId,
        ...(expectedBusinessId ? { id: expectedBusinessId } : {}),
      },
      select: {
        whatsappTokenEnc: true,
        whatsappWabaId: true,
        whatsappConnectionMode: true,
      },
    });
    if (!biz?.whatsappTokenEnc || !biz.whatsappWabaId) return null;
    return {
      phoneNumberId,
      token: this.encryption.decrypt(biz.whatsappTokenEnc),
      wabaId: biz.whatsappWabaId,
      connectionMode: biz.whatsappConnectionMode ?? null,
    };
  }

  async getStatusInfoForBusiness(
    businessId: string,
  ): Promise<WhatsappStatusInfo> {
    if (this.useNewSchema) {
      const wa = await this.prisma.whatsappAccount.findFirst({
        where: { businessId },
        include: {
          phoneNumbers: { where: { isPrimary: true }, take: 1 },
        },
      });
      if (wa && wa.phoneNumbers.length > 0) {
        const pn = wa.phoneNumbers[0];
        return {
          phoneNumberId: pn.phoneNumberId,
          tokenEnc: wa.tokenEnc,
          wabaId: wa.wabaId,
          displayPhone: pn.displayPhone,
          displayName: pn.displayName,
          connectionMode: wa.connectionMode ?? null,
          businessPortfolioId: wa.ownerBusinessPortfolioId,
        };
      }
    }

    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        whatsappPhoneNumberId: true,
        whatsappTokenEnc: true,
        whatsappWabaId: true,
        whatsappDisplayPhone: true,
        whatsappDisplayName: true,
        whatsappConnectionMode: true,
        whatsappBusinessId: true,
      },
    });
    return {
      phoneNumberId: biz?.whatsappPhoneNumberId ?? null,
      tokenEnc: biz?.whatsappTokenEnc ?? null,
      wabaId: biz?.whatsappWabaId ?? null,
      displayPhone: biz?.whatsappDisplayPhone ?? null,
      displayName: biz?.whatsappDisplayName ?? null,
      connectionMode: biz?.whatsappConnectionMode ?? null,
      businessPortfolioId: biz?.whatsappBusinessId ?? null,
    };
  }

  async findBusinessByWabaId(
    wabaId: string,
  ): Promise<{ businessId: string } | null> {
    if (this.useNewSchema) {
      const wa = await this.prisma.whatsappAccount.findUnique({
        where: { wabaId },
        select: { businessId: true },
      });
      if (wa) return { businessId: wa.businessId };
    }

    const biz = await this.prisma.business.findFirst({
      where: { whatsappWabaId: wabaId },
      select: { id: true },
    });
    if (biz) return { businessId: biz.id };
    return null;
  }

  async findBusinessByPhoneNumberId(
    phoneNumberId: string,
  ): Promise<{ businessId: string } | null> {
    if (this.useNewSchema) {
      const pn = await this.prisma.phoneNumber.findUnique({
        where: { phoneNumberId },
        select: {
          whatsappAccount: { select: { businessId: true } },
        },
      });
      if (pn) return { businessId: pn.whatsappAccount.businessId };
    }

    const biz = await this.prisma.business.findFirst({
      where: { whatsappPhoneNumberId: phoneNumberId },
      select: { id: true },
    });
    if (biz) return { businessId: biz.id };
    return null;
  }

  async isBusinessConnected(businessId: string): Promise<boolean> {
    if (this.useNewSchema) {
      const count = await this.prisma.whatsappAccount.count({
        where: { businessId },
      });
      if (count > 0) return true;
    }
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { whatsappPhoneNumberId: true },
    });
    return !!biz?.whatsappPhoneNumberId;
  }

  async countConnectedBusinesses(): Promise<number> {
    if (this.useNewSchema) {
      const count = await this.prisma.whatsappAccount.groupBy({
        by: ['businessId'],
      });
      return count.length;
    }
    return this.prisma.business.count({
      where: { whatsappPhoneNumberId: { not: null } },
    });
  }

  async listConnectedBusinessIds(): Promise<string[]> {
    if (this.useNewSchema) {
      const rows = await this.prisma.whatsappAccount.groupBy({
        by: ['businessId'],
      });
      return rows.map((r) => r.businessId);
    }
    const rows = await this.prisma.business.findMany({
      where: {
        whatsappPhoneNumberId: { not: null },
        whatsappTokenEnc: { not: null },
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }
}
