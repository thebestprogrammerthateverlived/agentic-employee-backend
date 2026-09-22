import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';

import { PrismaService } from '../common/services/prisma.service';
import type { AddPhoneNumberDto } from './dto/add-phone-number.dto';

@Injectable()
export class PhoneNumberService {
  private readonly logger = new Logger(PhoneNumberService.name);

  constructor(private readonly prisma: PrismaService) {}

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
        'No WhatsApp account found. Complete Embedded Signup first.',
      );
    }

    // Stage 4.5 — number cap enforcement. business_capability_update webhook
    // (Stage 6) raises maxPhoneNumbers from 2 → 20 after Meta verification.
    const currentCount = wa.phoneNumbers.length;
    if (currentCount >= wa.maxPhoneNumbers) {
      throw new ForbiddenException(
        `Phone number limit reached (${wa.maxPhoneNumbers}). Contact support to increase your limit.`,
      );
    }

    try {
      const created = await this.prisma.phoneNumber.create({
        data: {
          whatsappAccountId: wa.id,
          phoneNumberId: dto.phoneNumberId,
          displayPhone: dto.displayPhone,
          displayName: dto.displayName,
          language: dto.language ?? 'auto',
          isPrimary: dto.isPrimary ?? false,
          connectedAt: new Date(),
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

      this.logger.log(
        `Phone number added: business=${businessId} pnid=${dto.phoneNumberId} (${currentCount + 1}/${wa.maxPhoneNumbers})`,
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
