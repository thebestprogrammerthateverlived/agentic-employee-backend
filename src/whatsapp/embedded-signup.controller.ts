import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  UseGuards,
} from '@nestjs/common';
import { randomInt } from 'node:crypto';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { CATALOG_DIRTY_SET_KEY } from '../catalog/catalog-dirty';
import { EmbeddedSignupExchangeDto } from './dto/embedded-signup-exchange.dto';
import { MetaGraphService } from './meta-graph.service';
import { WhatsappStatusService } from './whatsapp-status.service';

/**
 * Embedded Signup server-side completion.
 *
 * Flow (after the frontend's FB.login → WA_EMBEDDED_SIGNUP FINISH event):
 *   1. Frontend POSTs { code, phoneNumberId, wabaId } here (JWT auth).
 *   2. We exchange `code` for a long-lived Business Integration System User
 *      access token via Meta `oauth/access_token` (code TTL = 30s).
 *   3. Subscribe our app to the WABA so webhooks start flowing
 *      (`POST /{waba_id}/subscribed_apps`).
 *   4. Register the phone number with a fresh random 6-digit two-factor PIN
 *      (`POST /{phone_number_id}/register`).
 *   5. Fetch display fields (`GET /{phone_number_id}?fields=…`).
 *   6. Persist the encrypted access token + ids on the Business row.
 *
 * Security:
 *   - JwtAuthGuard scopes the business by JWT (we NEVER trust businessId
 *     from the body). The DTO is class-validated.
 *   - Access token encrypted with AES-256-GCM (`EncryptionService`) before
 *     DB write.
 *   - The PIN is generated server-side (so the seller can't pick a weak one)
 *     and only its SHA-256 is stored — Meta is the system of record for the
 *     PIN, we just keep the hash for audit.
 *
 * Rate limiting: not enforced here. The frontend gates this behind the
 * FB.login flow, so a malicious caller would have to also produce a valid
 * Meta `code`. If/when we expose a rebind endpoint we should add a Redis
 * per-business 5/h cap (same pattern as forgot-password).
 */
@Controller('whatsapp/embedded-signup')
@UseGuards(JwtAuthGuard)
export class EmbeddedSignupController {
  private readonly logger = new Logger(EmbeddedSignupController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly meta: MetaGraphService,
    private readonly status: WhatsappStatusService,
    private readonly redis: RedisService,
  ) {}

  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  async exchange(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: EmbeddedSignupExchangeDto,
  ): Promise<{
    success: true;
    phoneNumber: string | null;
    displayName: string | null;
    qualityRating: string | null;
  }> {
    // Refuse to overwrite an existing connection silently — the seller must
    // explicitly disconnect first. This prevents an attacker who somehow got a
    // valid code from hijacking a connected tenant by re-running the flow.
    const existing = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { whatsappPhoneNumberId: true },
    });
    if (existing?.whatsappPhoneNumberId) {
      throw new BadRequestException(
        'WhatsApp is already connected for this business. Disconnect first to relink.',
      );
    }

    // 1. Exchange the code (30s TTL — short-circuits on Meta error).
    const { accessToken } = await this.meta.exchangeCodeForToken(dto.code);

    // 2. Subscribe to webhooks. Done before register so we don't miss the
    //    first delivery if the seller sends a test message immediately.
    await this.meta.subscribeApp({ wabaId: dto.wabaId, accessToken });

    // 3. Register the phone number. Use a fresh CSPRNG 6-digit PIN.
    //    randomInt avoids modulo bias from Math.random/randomBytes-mod-10^6.
    const pin = randomInt(0, 1_000_000).toString().padStart(6, '0');
    await this.meta.registerPhoneNumber(dto.phoneNumberId, pin, accessToken);

    // 4. Fetch display fields for the dashboard cache.
    const info = await this.meta.getPhoneNumberInfo(
      dto.phoneNumberId,
      accessToken,
    );

    // 5. Persist. Token encrypted via AES-256-GCM. Note: we do NOT auto-flip
    //    isLive here — that's the setup-fee gate's job (see PaymentAccountService).
    //    Connecting WhatsApp without having paid the setup fee should leave
    //    the agent dormant (isLive=false) on purpose.
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        whatsappPhoneNumberId: dto.phoneNumberId,
        whatsappWabaId: dto.wabaId,
        whatsappBusinessId: dto.wabaId, // kept for back-compat with older readers
        whatsappTokenEnc: this.encryption.encrypt(accessToken),
        whatsappDisplayPhone: info.display_phone_number ?? null,
        whatsappDisplayName: info.verified_name ?? null,
        whatsappMetaPinHash: this.status.hashPin(pin),
        whatsappConnectedAt: new Date(),
      },
    });

    // 6. Prime the cache so the dashboard's next poll is instant + accurate.
    await this.status.invalidateCache(businessId);

    // 7. If the seller already has the native cart enabled, flag their catalog
    //    for a background push so it (re)attaches to this WABA + repopulates —
    //    it "builds itself" on connect. No-op when native cart is off (checked at
    //    drain time). Fire-and-forget via the dirty-set (importing CatalogModule
    //    here would cycle with WhatsappModule).
    void this.redis.sadd(CATALOG_DIRTY_SET_KEY, businessId).catch(() => {});

    this.logger.log(
      `Embedded Signup connected business=${businessId} phone_number_id=${dto.phoneNumberId} waba=${dto.wabaId}`,
    );

    return {
      success: true,
      phoneNumber: info.display_phone_number ?? null,
      displayName: info.verified_name ?? null,
      qualityRating: info.quality_rating ?? null,
    };
  }
}
