import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { EasyshipProvider } from './providers/easyship.provider';
import { MockShippingProvider } from './providers/mock.provider';
import { TerminalProvider } from './providers/terminal.provider';
import type {
  CreateShipmentInput,
  CreatedShipment,
  ShippingProvider,
  ShippingQuote,
  TrackingUpdate,
} from './shipping-provider.interface';

/**
 * Routes ShippingProvider calls. **Terminal-only** (decided 2026-06-11):
 * Terminal Africa (TShip) covers BOTH local African delivery AND international
 * shipping — its carrier list includes DHL Express, FedEx, Aramex and UPS that
 * move parcels between Africa, North America and Europe (verified against
 * https://docs.terminal.africa/tship/miscallaneous/carriers-available). The
 * operator also cannot open an Easyship account from Nigeria. So every seller
 * routes to Terminal regardless of country.
 *
 * `EasyshipProvider` is kept in the codebase but DORMANT (never selected here)
 * as a ready fallback if a future seller's pickup country is one Terminal can't
 * serve as an origin. To re-enable it, branch on country here again.
 *
 * Mock mode: if Terminal's key is missing AND we're in non-production, swap in
 * MockShippingProvider so local dev runs without keys. Production missing-key
 * behavior is enforced by the provider's `secretKey()` getter
 * (ServiceUnavailableException at point of use).
 */
@Injectable()
export class ShippingProviderRouter {
  private readonly logger = new Logger(ShippingProviderRouter.name);

  constructor(
    private readonly terminal: TerminalProvider,
    private readonly easyship: EasyshipProvider,
    private readonly mock: MockShippingProvider,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  /**
   * Resolve the concrete provider for a business. Public so the webhook
   * controller can fetch the right provider for signature verification when
   * dispatched by provider id rather than business id.
   */
  async resolveForBusiness(businessId: string): Promise<ShippingProvider> {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: { country: true },
    });
    return this.resolveForCountry(biz.country ?? 'NG');
  }

  resolveForCountry(country: string): ShippingProvider {
    // Terminal-only: every seller uses Terminal Africa (see class doc).
    const candidate: ShippingProvider = this.terminal;
    if (this.shouldFallbackToMock(candidate)) {
      this.logger.warn(
        `[mock] ${candidate.id} key not configured (non-prod) — using MockShippingProvider for ${country}`,
      );
      return this.mock;
    }
    return candidate;
  }

  resolveByProviderId(providerId: string): ShippingProvider {
    switch (providerId) {
      case 'terminal':
        return this.terminal;
      case 'easyship':
        return this.easyship;
      case 'mock':
        return this.mock;
      default:
        throw new Error(`Unknown shipping provider id: ${providerId}`);
    }
  }

  private shouldFallbackToMock(p: ShippingProvider): boolean {
    const env = this.config.get('NODE_ENV', { infer: true });
    if (env === 'production') return false;
    if (p.id === 'terminal') {
      return !this.config.get('TERMINAL_AFRICA_SECRET_KEY', { infer: true });
    }
    if (p.id === 'easyship') {
      return !this.config.get('EASYSHIP_API_KEY', { infer: true });
    }
    return false;
  }

  // -------- ShippingProvider passthrough (for callers that have only a
  // businessId in hand — they can call router.getQuotes etc. via the facade) --

  readonly id = 'router' as const;

  /** Not used in this shape — the router does NOT itself implement the
   *  interface 1:1 because every call must be tied to a businessId.
   *  Callers use ShippingService instead. Kept here for safety only. */
  async getQuotesForBusiness(
    businessId: string,
    input: Omit<CreateShipmentInput, 'selectedQuoteProviderId' | 'orderRef'>,
  ): Promise<ShippingQuote[]> {
    const p = await this.resolveForBusiness(businessId);
    return p.getQuotes(input);
  }

  async createShipmentForBusiness(
    businessId: string,
    input: CreateShipmentInput,
  ): Promise<CreatedShipment> {
    const p = await this.resolveForBusiness(businessId);
    return p.createShipment(input);
  }

  async getTrackingForBusiness(
    businessId: string,
    shipmentId: string,
  ): Promise<TrackingUpdate[]> {
    const p = await this.resolveForBusiness(businessId);
    return p.getTracking(shipmentId);
  }
}
