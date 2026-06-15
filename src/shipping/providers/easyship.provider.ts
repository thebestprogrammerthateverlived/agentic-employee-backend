import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import type { EnvConfig } from '../../common/config/env.config';
import type {
  CreateShipmentInput,
  CreatedShipment,
  ShippingProvider,
  ShippingQuote,
  TrackingStatus,
  TrackingUpdate,
} from '../shipping-provider.interface';

/**
 * Easyship Public REST API client over native `fetch` (no SDK — same
 * supply-chain stance as P9 / TerminalProvider).
 *
 * Verified live 2026-05-28:
 *   - Base URL:  https://public-api.easyship.com/2024-09/
 *     (https://developers.easyship.com/reference/shipments_create returns
 *     `https://public-api.easyship.com/2024-09/shipments`)
 *   - Auth:      `Authorization: Bearer <EASYSHIP_API_KEY>`
 *     (https://developers.easyship.com/reference/authentication)
 *   - Rates:     POST /2024-09/rates              (scope `public.rate:read`)
 *   - Shipments: POST /2024-09/shipments          (scope `public.shipment:write`)
 *   - Tracking:  GET  /2024-09/shipments/{id}/trackings (scope `public.track:read`)
 *   - Webhooks:  signature is a JWT (HS256) in `X-EASYSHIP-SIGNATURE`, signed
 *                with a dashboard secret that starts `webh_` and decodes to
 *                {iss, easyship_company_id, …}
 *     (https://developers.easyship.com/reference/webhooks-guide)
 *
 * MOCK fallback: when EASYSHIP_API_KEY is unset AND not production, the router
 * swaps in MockShippingProvider before us so live calls are never attempted. In
 * production a missing key throws ServiceUnavailableException at point of use
 * (same idiom as FlutterwaveProvider).
 */
const EASYSHIP_BASE_URL = 'https://public-api.easyship.com/2024-09';
const REQUEST_TIMEOUT_MS = 30_000;

interface EasyshipRateRow {
  courier_id?: string;
  courier_name?: string;
  courier_logo_url?: string;
  shipment_charge_total?: number;
  currency?: string;
  min_delivery_time?: number;
  max_delivery_time?: number;
  full_description?: string;
  service_name?: string;
  tracking_rating?: number;
  value_for_money_rating?: number;
}

interface EasyshipRatesResponse {
  rates?: EasyshipRateRow[];
}

interface EasyshipShipmentResponse {
  shipment?: {
    easyship_shipment_id?: string;
    platform_order_number?: string;
    label_url?: string;
    tracking_number?: string;
    selected_courier?: { name?: string };
    shipping_charge?: { total?: number; currency?: string };
    delivery_estimate?: { delivery_date?: string };
    label?: { tracking_number?: string; label_url?: string };
  };
}

interface EasyshipTrackingResponse {
  trackings?: Array<{
    status?: string;
    description?: string;
    location?: string;
    checkpoint_time?: string;
  }>;
}

@Injectable()
export class EasyshipProvider implements ShippingProvider {
  readonly id = 'easyship' as const;
  private readonly logger = new Logger(EasyshipProvider.name);

  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  private apiKey(): string {
    const k = this.config.get('EASYSHIP_API_KEY', { infer: true });
    if (!k) {
      throw new ServiceUnavailableException(
        'Easyship is not configured. Set EASYSHIP_API_KEY.',
      );
    }
    return k;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${EASYSHIP_BASE_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey()}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network error';
      this.logger.error(`Easyship ${method} ${path} transport failure: ${msg}`);
      throw new ServiceUnavailableException('Shipping provider is unreachable.');
    }

    const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
      error?: { message?: string } | string;
      message?: string;
    };

    if (!res.ok) {
      const msg =
        (typeof json.error === 'object' && json.error?.message) ||
        (typeof json.error === 'string' ? json.error : undefined) ||
        json.message ||
        `Easyship ${method} ${path} failed (${res.status})`;
      this.logger.error(`Easyship API error: ${msg}`);
      throw new ServiceUnavailableException(`Shipping provider error: ${msg}`);
    }

    return json as T;
  }

  // -------- ShippingProvider --------

  async getQuotes(
    input: Omit<CreateShipmentInput, 'selectedQuoteProviderId' | 'orderRef'>,
  ): Promise<ShippingQuote[]> {
    const body = this.buildRateRequest(input);
    const res = await this.request<EasyshipRatesResponse>('POST', '/rates', body);

    return (res.rates ?? []).map((r) => ({
      providerId: r.courier_id ?? 'unknown',
      serviceName: r.courier_name ?? r.service_name ?? 'Easyship',
      amount: typeof r.shipment_charge_total === 'number' ? r.shipment_charge_total : 0,
      currency: r.currency ?? 'USD',
      estimatedDeliveryDays:
        typeof r.max_delivery_time === 'number'
          ? r.max_delivery_time
          : typeof r.min_delivery_time === 'number'
            ? r.min_delivery_time
            : 0,
      trackingAvailable: true,
      raw: r,
    }));
  }

  async createShipment(input: CreateShipmentInput): Promise<CreatedShipment> {
    const body: Record<string, unknown> = {
      ...this.buildRateRequest(input),
      // Tell Easyship which courier the user picked (mirrors getQuotes.providerId).
      selected_courier_id: input.selectedQuoteProviderId,
    };
    if (input.orderRef) {
      body.platform_order_number = input.orderRef;
    }

    const res = await this.request<EasyshipShipmentResponse>(
      'POST',
      '/shipments',
      body,
    );
    const s = res.shipment ?? {};

    const trackingNumber =
      s.label?.tracking_number ??
      s.tracking_number ??
      s.easyship_shipment_id ??
      'unknown';
    const labelUrl = s.label?.label_url ?? s.label_url ?? '';

    return {
      shipmentId: s.easyship_shipment_id ?? 'unknown',
      trackingNumber,
      labelUrl,
      amount: s.shipping_charge?.total ?? 0,
      currency: s.shipping_charge?.currency ?? 'USD',
      estimatedDeliveryAt: s.delivery_estimate?.delivery_date
        ? new Date(s.delivery_estimate.delivery_date)
        : undefined,
    };
  }

  async getTracking(shipmentId: string): Promise<TrackingUpdate[]> {
    const res = await this.request<EasyshipTrackingResponse>(
      'GET',
      `/shipments/${encodeURIComponent(shipmentId)}/trackings`,
    );
    return (res.trackings ?? []).map((t) => ({
      shipmentId,
      status: mapEasyshipStatus(t.status),
      statusDetail: t.description,
      location: t.location,
      occurredAt: t.checkpoint_time ? new Date(t.checkpoint_time) : new Date(),
    }));
  }

  /**
   * Easyship signs webhooks with HS256 JWT in `X-EASYSHIP-SIGNATURE`. Secret
   * starts `webh_` (dashboard webhook config). We verify the signature in
   * constant time without pulling in a JWT library — JWT is just three
   * base64url-encoded parts joined by `.` and an HS256 signature over
   * `header.payload`.
   */
  verifyWebhookSignature(
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): boolean {
    void rawBody; // JWT carries its own payload; raw body is only for parsing.
    const provided = pickHeader(headers, 'x-easyship-signature');
    const secret = this.config.get('EASYSHIP_WEBHOOK_SECRET', { infer: true });
    if (!secret) {
      const env = this.config.get('NODE_ENV', { infer: true });
      if (env !== 'production') {
        this.logger.warn(
          'EASYSHIP_WEBHOOK_SECRET not set — skipping signature check (non-production only)',
        );
        return true;
      }
      return false;
    }
    if (!provided) return false;

    const parts = provided.split('.');
    if (parts.length !== 3) return false;
    const [headerPart, payloadPart, signaturePart] = parts;

    const signingInput = `${headerPart}.${payloadPart}`;
    const expected = createHmac('sha256', secret).update(signingInput).digest();
    let provided_sig: Buffer;
    try {
      provided_sig = Buffer.from(signaturePart, 'base64url');
    } catch {
      return false;
    }
    if (expected.length !== provided_sig.length) return false;
    return timingSafeEqual(expected, provided_sig);
  }

  parseWebhook(rawBody: Buffer): TrackingUpdate {
    const body = JSON.parse(rawBody.toString('utf8')) as {
      resource_type?: string;
      event_type?: string;
      payload?: {
        easyship_shipment_id?: string;
        status?: string;
        description?: string;
        location?: string;
        checkpoint_time?: string;
      };
    };
    const p = body.payload ?? {};
    return {
      shipmentId: p.easyship_shipment_id ?? 'unknown',
      status: mapEasyshipEventToStatus(body.event_type, p.status),
      statusDetail: p.description,
      location: p.location,
      occurredAt: p.checkpoint_time ? new Date(p.checkpoint_time) : new Date(),
    };
  }

  // -------- internals --------

  private buildRateRequest(
    input: Omit<CreateShipmentInput, 'selectedQuoteProviderId' | 'orderRef'>,
  ): Record<string, unknown> {
    const totalWeightKg = input.items.reduce(
      (a, it) => a + Math.max(it.weightKg, 0.01) * Math.max(it.quantity, 1),
      0,
    );
    const totalValueUsd = input.items.reduce(
      (a, it) => a + Math.max(it.valueUsd, 0) * Math.max(it.quantity, 1),
      0,
    );
    return {
      origin_address: this.toEasyshipAddress(input.origin),
      destination_address: this.toEasyshipAddress(input.destination),
      // Single parcel containing the aggregated cargo. For per-parcel granularity
      // we'd split this — MVP uses one parcel.
      parcels: [
        {
          total_actual_weight: round2(totalWeightKg),
          box: { slug: 'custom', length: 30, width: 25, height: 15 },
          items: input.items.map((it) => ({
            quantity: it.quantity,
            actual_weight: round2(it.weightKg),
            declared_currency: 'USD',
            declared_customs_value: round2(it.valueUsd),
            description: it.description,
            sku: it.sku,
          })),
        },
      ],
      incoterms: 'DDU',
      insurance: { is_insured: false },
      // Hint to the customs engine.
      total_actual_weight: round2(totalWeightKg),
      shipping_settings: {
        units: { weight: 'kg', dimensions: 'cm' },
      },
      // Marker used by parseWebhook context — Easyship round-trips this.
      digest: createHash('sha256')
        .update(`${input.origin.country}|${input.destination.country}|${totalValueUsd}`)
        .digest('hex')
        .slice(0, 16),
    };
  }

  private toEasyshipAddress(a: {
    name: string;
    email?: string;
    phone: string;
    line1: string;
    line2?: string;
    city: string;
    state?: string;
    postalCode?: string;
    country: string;
  }): Record<string, unknown> {
    const [first, ...rest] = a.name.split(' ');
    return {
      contact_name: a.name,
      contact_email: a.email,
      contact_phone: a.phone,
      first_name: first || a.name,
      last_name: rest.join(' ') || '-',
      line_1: a.line1,
      line_2: a.line2,
      city: a.city,
      state: a.state,
      postal_code: a.postalCode,
      country_alpha2: a.country.toUpperCase(),
    };
  }
}

// ---------- helpers ----------

function pickHeader(
  h: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const v = h[name] ?? h[name.toLowerCase()];
  if (Array.isArray(v)) return v[0];
  return v;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function mapEasyshipStatus(s?: string): TrackingStatus {
  if (!s) return 'PENDING';
  const k = s.toLowerCase();
  if (k.includes('delivered')) return 'DELIVERED';
  if (k.includes('transit') || k.includes('out_for_delivery') || k.includes('shipped'))
    return 'IN_TRANSIT';
  if (k.includes('cancel')) return 'CANCELLED';
  if (k.includes('fail') || k.includes('exception') || k.includes('return'))
    return 'EXCEPTION';
  return 'PENDING';
}

function mapEasyshipEventToStatus(
  event?: string,
  status?: string,
): TrackingStatus {
  if (!event) return mapEasyshipStatus(status);
  switch (event) {
    case 'shipment.delivered':
    case 'tracking.delivered':
      return 'DELIVERED';
    case 'tracking.in_transit':
    case 'shipment.in_transit':
      return 'IN_TRANSIT';
    case 'shipment.cancelled':
    case 'tracking.cancelled':
      return 'CANCELLED';
    case 'tracking.exception':
    case 'shipment.exception':
      return 'EXCEPTION';
    default:
      return mapEasyshipStatus(status);
  }
}
