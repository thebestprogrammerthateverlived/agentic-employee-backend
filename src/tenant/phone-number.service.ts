import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';

import { PrismaService } from '../common/services/prisma.service';
import { EncryptionService } from '../common/services/encryption.service';
import { RedisService } from '../common/services/redis.service';
import { MetaGraphService } from '../whatsapp/meta-graph.service';
import type { AddPhoneNumberDto } from './dto/add-phone-number.dto';

@Injectable()
export class PhoneNumberService {
  private readonly logger = new Logger(PhoneNumberService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly meta: MetaGraphService,
    private readonly redis: RedisService,
  ) {}

  async listForBusiness(businessId: string) {
    const wa = await this.prisma.whatsappAccount.findFirst({
      where: { businessId },
      select: {
        id: true,
        wabaId: true,
        maxPhoneNumbers: true,
        phoneNumbers: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            phoneNumberId: true,
            displayPhone: true,
            displayName: true,
            language: true,
            greeting: true,
            tone: true,
            customInstructions: true,
            isPrimary: true,
            qualityRating: true,
            status: true,
            createdAt: true,
          },
        },
      },
    });
    if (!wa) {
      return { wabaId: null, maxPhoneNumbers: 0, phoneNumbers: [] };
    }
    return {
      wabaId: wa.wabaId,
      maxPhoneNumbers: wa.maxPhoneNumbers,
      phoneNumbers: wa.phoneNumbers,
    };
  }

  async addNumber(businessId: string, dto: AddPhoneNumberDto) {
    const wa = await this.prisma.whatsappAccount.findFirst({
      where: { businessId },
      include: { phoneNumbers: { select: { id: true } } },
    });
    if (!wa) {
      throw new NotFoundException(
        'No WhatsApp account found. Open Facebook Connect and choose an account first.',
      );
    }

    if (!wa.tokenEnc) throw new BadRequestException('Reconnect with Facebook Connect before adding a phone number.');
    let accessToken: string;
    try { accessToken = this.encryption.decrypt(wa.tokenEnc); }
    catch { throw new BadRequestException('Reconnect with Facebook Connect to refresh this WhatsApp account.'); }
    const authorizedPhones = await this.meta.getPhoneNumbersForWaba(wa.wabaId, accessToken);
    if (!authorizedPhones.some((phone) => phone.id === dto.phoneNumberId)) {
      throw new ForbiddenException('This phone number is not on your connected WhatsApp account. Open Facebook Connect to choose or add a number.');
    }
    const info = await this.meta.getPhoneNumberInfo(dto.phoneNumberId, accessToken);
    const connected = info.status === 'CONNECTED' && info.platform_type === 'CLOUD_API';
    if (dto.isPrimary && !connected) {
      throw new BadRequestException('Activate this number in Facebook Connect before making it the primary phone.');
    }

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const current = await tx.whatsappAccount.findUnique({ where: { id: wa.id }, include: { phoneNumbers: { select: { id: true } } } });
        if (!current || current.businessId !== businessId || current.tokenEnc !== wa.tokenEnc) {
          throw new ConflictException('Your WhatsApp connection changed. Refresh Facebook Connect and try again.');
        }
        const existingPhone = await tx.phoneNumber.findUnique({ where: { phoneNumberId: dto.phoneNumberId }, select: { id: true } });
        const legacyPhoneOwner = await tx.business.findUnique({ where: { whatsappPhoneNumberId: dto.phoneNumberId }, select: { id: true } });
        const legacyWabaOwner = await tx.business.findFirst({ where: { whatsappWabaId: wa.wabaId, id: { not: businessId } }, select: { id: true } });
        if (existingPhone || legacyWabaOwner || (legacyPhoneOwner && legacyPhoneOwner.id !== businessId)) {
          throw new ForbiddenException('This phone number or WhatsApp account is already registered to a business.');
        }
        if (current.phoneNumbers.length >= current.maxPhoneNumbers) {
          throw new ForbiddenException(`Phone number limit reached (${current.maxPhoneNumbers}). Contact support to increase your limit.`);
        }
        if (dto.isPrimary) {
          await tx.phoneNumber.updateMany({ where: { whatsappAccount: { businessId }, isPrimary: true }, data: { isPrimary: false } });
          await tx.business.update({ where: { id: businessId }, data: {
            whatsappPhoneNumberId: dto.phoneNumberId, whatsappWabaId: wa.wabaId, whatsappTokenEnc: wa.tokenEnc,
            whatsappDisplayPhone: info.display_phone_number ?? null, whatsappDisplayName: info.verified_name ?? null,
            whatsappMetaPinHash: null, whatsappConnectedAt: new Date(),
            whatsappConnectionMode: info.is_on_biz_app ? 'COEXISTENCE' : 'FULL_MIGRATION',
          } });
        }
        return tx.phoneNumber.create({
        data: {
          whatsappAccountId: wa.id,
          phoneNumberId: dto.phoneNumberId,
          displayPhone: info.display_phone_number ?? null,
          displayName: info.verified_name ?? null,
          language: dto.language ?? 'auto',
          isPrimary: dto.isPrimary ?? false,
          connectedAt: connected ? new Date() : null,
          platformType: info.platform_type, isOnBizApp: info.is_on_biz_app,
          status: info.status, codeVerificationStatus: info.code_verification_status,
        },
        select: {
          id: true,
          phoneNumberId: true,
          displayPhone: true,
          displayName: true,
          language: true,
          isPrimary: true,
          createdAt: true,
        },
        });
      }, { isolationLevel: 'Serializable' });
      if (dto.isPrimary) await this.redis.del(`whatsapp:meta_info:${businessId}`);

      this.logger.log(
        `Phone number linked: business=${businessId} pnid=${dto.phoneNumberId}`,
      );
      return created;
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ForbiddenException(
          `Phone number ${dto.phoneNumberId} is already registered.`,
        );
      }
      throw err;
    }
  }
}
