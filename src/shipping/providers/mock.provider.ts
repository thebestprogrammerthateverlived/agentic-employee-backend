import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';

import type {
  CreateShipmentInput,
  CreatedShipment,
  ShippingProvider,
  ShippingQuote,
  TrackingUpdate,
} from '../shipping-provider.interface';

/**
 * Mock shipping provider. Takes over when neither Terminal Africa nor Easyship
 * keys are configured in non-production — mirrors the FlutterwaveProvider mock
 * mode (P9) so the app stays runnable locally without live credentials.
 *
 * IDs and quote prices are deterministic (hash of the input) so tests and
 * snapshot-style review of agent transcripts stay stable.
 */
@Injectable()
export class MockShippingProvider implements ShippingProvider {
  readonly id = 'mock' as const;
  private readonly logger = new Logger(MockShippingProvider.name);

  async getQuotes(
    input: Omit<CreateShipmentInput, 'selectedQuoteProviderId' | 'orderRef'>,
  ): Promise<ShippingQuote[]> {
    const seed = this.hashSeed(input);
    const totalWeightKg = input.items.reduce(
      (a, i) => a + i.weightKg * i.quantity,
      0,
    );
    const isAfrica = this.isAfricaCountry(input.origin.country);
    const currency = isAfrica ? 'NGN' : 'USD';
    const base = isAfrica ? 2500 : 18; // ~₦2.5k or $18 minimum
    const perKg = isAfrica ? 800 : 6;

    this.logger.warn(`[MOCK] getQuotes ${input.origin.country} → ${input.destination.country}`);

    return [
      {
        providerId: `mock-rate-std-${seed}`,
        serviceName: 'MOCK Standard',
        amount: round2(base + totalWeightKg * perKg),
        currency,
        estimatedDeliveryDays: isAfrica ? 4 : 8,
        trackingAvailable: true,
        raw: { mock: true, tier: 'standard', seed },
      },
      {
        providerId: `mock-rate-exp-${seed}`,
        serviceName: 'MOCK Express',
        amount: round2(base * 2 + totalWeightKg * perKg * 1.6),
        currency,
        estimatedDeliveryDays: isAfrica ? 2 : 3,
        trackingAvailable: true,
        raw: { mock: true, tier: 'express', seed },
      },
    ];
  }

  async createShipment(input: CreateShipmentInput): Promise<CreatedShipment> {
    const seed = this.hashSeed(input);
    const quotes = await this.getQuotes(input);
    const picked =
      quotes.find((q) => q.providerId === input.selectedQuoteProviderId) ??
      quotes[0];

    this.logger.warn(`[MOCK] createShipment ${seed} (${picked.serviceName})`);

    return {
      shipmentId: `mock-ship-${seed}`,
      trackingNumber: `MOCKTRK${seed.slice(0, 10).toUpperCase()}`,
      labelUrl: `https://mock.shipping/labels/${seed}.pdf`,
      amount: picked.amount,
      currency: picked.currency,
      estimatedDeliveryAt: addDays(new Date(), picked.estimatedDeliveryDays),
    };
  }

  async getTracking(shipmentId: string): Promise<TrackingUpdate[]> {
    return [
      {
        shipmentId,
        status: 'PENDING',
        statusDetail: 'Label created (mock)',
        occurredAt: new Date(),
      },
    ];
  }

  /** Mock provider has no signing secret; allow anything in non-prod. */
  verifyWebhookSignature(): boolean {
    return true;
  }

  parseWebhook(rawBody: Buffer): TrackingUpdate {
    const json = JSON.parse(rawBody.toString('utf8')) as {
      shipmentId?: string;
      status?: TrackingUpdate['status'];
      statusDetail?: string;
      occurredAt?: string;
      location?: string;
    };
    return {
      shipmentId: json.shipmentId ?? 'mock-unknown',
      status: json.status ?? 'IN_TRANSIT',
      statusDetail: json.statusDetail,
      occurredAt: json.occurredAt ? new Date(json.occurredAt) : new Date(),
      location: json.location,
    };
  }

  private hashSeed(input: object): string {
    return createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16);
  }

  private isAfricaCountry(c: string): boolean {
    return /^(NG|KE|GH|ZA|TZ|UG|RW|EG|MA|CI|SN|CM|ET|ZM|ZW)$/i.test(c);
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function addDays(d: Date, days: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + days);
  return r;
}
