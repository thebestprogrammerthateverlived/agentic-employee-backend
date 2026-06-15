import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';

export type Surface =
  | { kind: 'control'; controlPhoneNumberId: string }
  | { kind: 'tenant'; businessId: string; phoneNumberId: string }
  | { kind: 'unknown'; phoneNumberId: string };

/**
 * §5.1: every webhook's FIRST decision is which surface it came from, by
 * metadata.phone_number_id.
 * - Matches PLATFORM_CONTROL_PHONE_NUMBER_ID → control surface (P4 router)
 * - Matches a Business.whatsappPhoneNumberId → that tenant
 * - Otherwise → unknown (invariant 9: never trust client-supplied tenant input)
 */
@Injectable()
export class TenantResolverService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  async resolve(phoneNumberId: string): Promise<Surface> {
    const controlId = this.config.get('PLATFORM_CONTROL_PHONE_NUMBER_ID', {
      infer: true,
    });
    if (controlId && phoneNumberId === controlId) {
      return { kind: 'control', controlPhoneNumberId: phoneNumberId };
    }

    const business = await this.prisma.business.findUnique({
      where: { whatsappPhoneNumberId: phoneNumberId },
      select: { id: true },
    });

    if (business) {
      return { kind: 'tenant', businessId: business.id, phoneNumberId };
    }
    return { kind: 'unknown', phoneNumberId };
  }
}
