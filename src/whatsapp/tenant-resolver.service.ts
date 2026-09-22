import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import {
  PhoneNumberConfig,
  WhatsappCredentialResolver,
} from './whatsapp-credential-resolver.service';

export type Surface =
  | { kind: 'control'; controlPhoneNumberId: string }
  | {
      kind: 'tenant';
      businessId: string;
      phoneNumberId: string;
      phoneConfig?: PhoneNumberConfig;
    }
  | { kind: 'unknown'; phoneNumberId: string };

@Injectable()
export class TenantResolverService {
  constructor(
    private readonly resolver: WhatsappCredentialResolver,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  async resolve(phoneNumberId: string): Promise<Surface> {
    const controlId = this.config.get('PLATFORM_CONTROL_PHONE_NUMBER_ID', {
      infer: true,
    });
    if (controlId && phoneNumberId === controlId) {
      return { kind: 'control', controlPhoneNumberId: phoneNumberId };
    }

    const resolved = await this.resolver.resolveByPhoneNumberId(phoneNumberId);
    if (resolved) {
      return {
        kind: 'tenant',
        businessId: resolved.businessId,
        phoneNumberId,
        phoneConfig: resolved.config,
      };
    }
    return { kind: 'unknown', phoneNumberId };
  }
}
