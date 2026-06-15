import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';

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
 * Terminal Africa (TShip) shipping client over native `fetch` (no SDK; same
 * supply-chain stance as P9).
 *
 * Documented flow (see `docs/Terminal Ship docs.txt` → "Ship with Code"):
 *   1. POST /packaging            — create (once-cached) a box to wrap parcels
 *   2. POST /addresses            — create pickup (warehouse) + delivery address
 *   3. POST /parcels              — create a parcel referencing a packaging_id
 *   4. GET  /rates/shipment       — rates for (pickup_address, delivery_address, parcel_id)
 *   5. POST /shipments            — create a DRAFT shipment (address_from/to + parcel)
 *   6. POST /shipments/pickup     — arrange pickup with { shipment_id, rate_id }
 *   7. GET  /shipments/track/:id  — latest tracking status / events
 *
 * Auth: `Authorization: Bearer <SECRET>` (docs → Authentication).
 * Base URL: live `https://api.terminal.africa/v1`, sandbox
 * `https://sandbox.terminal.africa/v1` (selected by TERMINAL_AFRICA_SANDBOX).
 *
 * Webhooks (docs → "Handling Webhook Events"): each call carries an
 * `X-Terminal-Signature` header = HMAC-SHA512 of **`JSON.stringify(body)`**
 * (the re-serialized JSON, NOT the raw bytes) keyed with your SECRET_KEY.
 * Event names: shipment.created / shipment.updated / shipment.in-transit /
 * shipment.delivered / shipment.cancelled / transaction.* etc.
 *
 * MOCK fallback: when TERMINAL_AFRICA_SECRET_KEY is unset AND not production,
 * the router swaps in MockShippingProvider before us so live calls are never
 * attempted. In production a missing key throws ServiceUnavailableException at
 * point of use (same idiom as FlutterwaveProvider).
 */
const REQUEST_TIMEOUT_MS = 30_000;

// ---- Terminal API request/response shapes (only the fields we use) ----

interface TerminalEnvelope<T> {
  status?: boolean | string;
  message?: string;
  data?: T;
}

interface TerminalAddressIn {
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  line1?: string;
  line2?: string;
  city: string;
  state: string;
  zip?: string;
  country: string; // ISO-2
}
interface TerminalAddressData {
  address_id: string;
}

interface TerminalParcelItem {
  name: string;
  description: string;
  type: 'parcel' | 'document';
  quantity: number;
  weight: number; // kg
  value: number; // declared value
  currency: string;
}
interface TerminalParcelData {
  parcel_id: string;
}

interface TerminalPackagingData {
  packaging_id: string;
}

/** Rate object — docs → "Get Rates for Shipment". `data` is an ARRAY of these. */
interface TerminalRate {
  rate_id?: string;
  amount?: number;
  currency?: string;
  carrier_name?: string;
  carrier_rate_description?: string;
  delivery_time?: string; // free-form e.g. "Within 5 days."
  carrier_logo?: string;
}

interface TerminalShipmentData {
  shipment_id?: string;
  status?: string;
  rate?: string;
  extras?: {
    tracking_number?: string;
    tracking_url?: string;
    // docs → "Shipment Extras": the printable PDF link is `shipping_label_url`
    // (a string). `shipping_label` is a separate OBJECT carrying raw PDF buffer
    // data — NOT the URL. We persist the URL, so read `shipping_label_url`.
    shipping_label_url?: string;
  };
  delivery_date?: string;
}

interface TerminalShipmentEvent {
  status?: string;
  description?: string;
  location?: string;
  created_at?: string;
}
interface TerminalTrackData {
  status?: string;
  shipment_id?: string;
  events?: TerminalShipmentEvent[];
  delivery_date?: string;
}

@Injectable()
export class TerminalProvider implements ShippingProvider {
  readonly id = 'terminal' as const;
  private readonly logger = new Logger(TerminalProvider.name);

  /** Lazily-created default packaging id, cached for the process lifetime so we
   *  don't POST /packaging on every quote. Keyed nowhere tenant-specific — the
   *  packaging is a generic box owned by the platform's TShip account. */
  private cachedPackagingId: string | null = null;

  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  private baseUrl(): string {
    const sandbox = this.config.get('TERMINAL_AFRICA_SANDBOX', { infer: true });
    return sandbox
      ? 'https://sandbox.terminal.africa/v1'
      : 'https://api.terminal.africa/v1';
  }

  private secretKey(): string {
    const k = this.config.get('TERMINAL_AFRICA_SECRET_KEY', { infer: true });
    if (!k) {
      throw new ServiceUnavailableException(
        'Terminal Africa is not configured. Set TERMINAL_AFRICA_SECRET_KEY.',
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
      res = await fetch(`${this.baseUrl()}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.secretKey()}`,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network error';
      this.logger.error(`Terminal ${method} ${path} transport failure: ${msg}`);
      throw new ServiceUnavailableException('Shipping provider is unreachable.');
    }

    const json = (await res.json().catch(() => ({}))) as TerminalEnvelope<T>;

    const ok =
      res.ok &&
      (json.status === true ||
        json.status === 'success' ||
        json.status === undefined);
    if (!ok) {
      const msg =
        json.message ?? `Terminal ${method} ${path} failed (${res.status})`;
      this.logger.error(`Terminal API error: ${msg}`);
      throw new ServiceUnavailableException(`Shipping provider error: ${msg}`);
    }

    if (json.data === undefined) {
      throw new ServiceUnavailableException(
        `Terminal ${method} ${path} returned no data.`,
      );
    }
    return json.data;
  }

  // -------- ShippingProvider --------

  async getQuotes(
    input: Omit<CreateShipmentInput, 'selectedQuoteProviderId' | 'orderRef'>,
  ): Promise<ShippingQuote[]> {
    const { pickupAddressId, deliveryAddressId, parcelId, currency } =
      await this.bootstrapResources(input);

    // docs → "Get Rates for Shipment": GET /rates/shipment, response `data` is
    // an ARRAY of rate objects (rate_id, amount, carrier_name, delivery_time…).
    const rates = await this.request<TerminalRate[]>(
      'GET',
      `/rates/shipment?pickup_address=${encodeURIComponent(pickupAddressId)}` +
        `&delivery_address=${encodeURIComponent(deliveryAddressId)}` +
        `&parcel_id=${encodeURIComponent(parcelId)}` +
        `&currency=${encodeURIComponent(currency)}`,
    );

    const list = Array.isArray(rates) ? rates : [];
    return list.map((r) => ({
      // Round-trip the rate_id + addr/parcel ids so createShipment can book this
      // exact carrier without re-creating resources.
      providerId: `${r.rate_id ?? 'unknown'}|${pickupAddressId}|${deliveryAddressId}|${parcelId}`,
      serviceName:
        [r.carrier_name, r.carrier_rate_description]
          .filter((s) => s && s.trim().length)
          .join(' — ') || 'Unknown carrier',
      amount: typeof r.amount === 'number' ? r.amount : 0,
      currency: r.currency ?? currency,
      estimatedDeliveryDays: parseDeliveryDays(r.delivery_time),
      trackingAvailable: true,
      raw: r,
    }));
  }

  async createShipment(input: CreateShipmentInput): Promise<CreatedShipment> {
    let pickupAddressId: string | undefined;
    let deliveryAddressId: string | undefined;
    let parcelId: string | undefined;
    let rateId: string | undefined;
    let currency: string | undefined;

    if (input.selectedQuoteProviderId) {
      const parts = input.selectedQuoteProviderId.split('|');
      if (parts.length === 4) {
        [rateId, pickupAddressId, deliveryAddressId, parcelId] = parts;
      }
    }

    // The quote round-trip created addresses from whatever the agent had at
    // quote time — which is often a PLACEHOLDER delivery address (customers give
    // a country/city first, full street address only at checkout). If the
    // booking input now carries a real street address, re-bootstrap fresh so the
    // shipment is created against the REAL destination (and re-pick the rate).
    const hasRealDestination = isRealStreetAddress(input.destination.line1);
    if (
      !pickupAddressId ||
      !deliveryAddressId ||
      !parcelId ||
      hasRealDestination
    ) {
      const boot = await this.bootstrapResources(input);
      pickupAddressId = boot.pickupAddressId;
      deliveryAddressId = boot.deliveryAddressId;
      parcelId = boot.parcelId;
      currency = boot.currency;
      // Stale rate_id no longer applies to the freshly-created resources.
      if (hasRealDestination) rateId = undefined;
    }

    if (!rateId) {
      // Need a rate to arrange pickup. Fetch rates and take the cheapest.
      const rates = await this.request<TerminalRate[]>(
        'GET',
        `/rates/shipment?pickup_address=${encodeURIComponent(pickupAddressId)}` +
          `&delivery_address=${encodeURIComponent(deliveryAddressId)}` +
          `&parcel_id=${encodeURIComponent(parcelId)}` +
          `&currency=${encodeURIComponent(currency ?? currencyForCountry(input.origin.country))}`,
      );
      const list = (Array.isArray(rates) ? rates : []).filter((r) => r.rate_id);
      if (!list.length) {
        throw new ServiceUnavailableException(
          'No shipping rates available for this route.',
        );
      }
      list.sort((a, b) => (a.amount ?? Infinity) - (b.amount ?? Infinity));
      rateId = list[0].rate_id;
    }

    // Step 5 — docs → "Create Shipment": POST /shipments creates a DRAFT
    // shipment (address_from / address_to / parcel). The response `shipment_id`
    // is then used to arrange pickup.
    const draft = await this.request<TerminalShipmentData>(
      'POST',
      '/shipments',
      {
        address_from: pickupAddressId,
        address_to: deliveryAddressId,
        parcel: parcelId,
        shipment_purpose: 'commercial',
        ...(input.orderRef ? { metadata: { order_ref: input.orderRef } } : {}),
      },
    );
    const shipmentId = draft.shipment_id;
    if (!shipmentId) {
      throw new ServiceUnavailableException(
        'Terminal did not return a shipment_id.',
      );
    }

    // Step 6 — docs → "Arrange Pickup & Delivery for Shipment":
    // POST /shipments/pickup with { shipment_id, rate_id }. THIS is what
    // actually books the carrier and returns tracking info in `extras`.
    const arranged = await this.request<TerminalShipmentData>(
      'POST',
      '/shipments/pickup',
      {
        shipment_id: shipmentId,
        rate_id: rateId,
      },
    );

    const extras = arranged.extras ?? {};
    return {
      shipmentId: arranged.shipment_id ?? shipmentId,
      trackingNumber: extras.tracking_number ?? arranged.shipment_id ?? shipmentId,
      labelUrl: extras.shipping_label_url ?? '',
      // The rate amount is not echoed in the pickup response; the caller already
      // knows the quoted amount (it picked the rate). We surface 0 here so the
      // shipment row's `amount` is the rate amount when the service overrides it,
      // otherwise 0. ShippingService persists the input rate when available.
      amount: 0,
      currency: currencyForCountry(input.origin.country),
      estimatedDeliveryAt: arranged.delivery_date
        ? new Date(arranged.delivery_date)
        : undefined,
    };
  }

  async getTracking(shipmentId: string): Promise<TrackingUpdate[]> {
    // docs → "Track a Shipment": GET /shipments/track/:shipment_id. Returns a
    // shipment object with top-level `status` + an `events` array.
    const data = await this.request<TerminalTrackData>(
      'GET',
      `/shipments/track/${encodeURIComponent(shipmentId)}`,
    );
    const events = data.events ?? [];
    if (events.length === 0) {
      // No granular events yet — surface the top-level status as one update.
      return [
        {
          shipmentId: data.shipment_id ?? shipmentId,
          status: mapTerminalStatus(data.status),
          occurredAt: new Date(),
        },
      ];
    }
    return events.map((e) => ({
      shipmentId: data.shipment_id ?? shipmentId,
      status: mapTerminalStatus(e.status ?? data.status),
      statusDetail: e.description,
      location: e.location,
      occurredAt: e.created_at ? new Date(e.created_at) : new Date(),
    }));
  }

  /**
   * Verify the webhook signature. Per docs → "Handling Webhook Events", the
   * `X-Terminal-Signature` header is `HMAC-SHA512(JSON.stringify(body))` keyed
   * with the API SECRET_KEY — i.e. computed over the *re-serialized* JSON, NOT
   * the raw request bytes. We therefore parse + re-stringify rawBody to
   * reproduce the hash exactly. TERMINAL_AFRICA_WEBHOOK_SECRET overrides the
   * signing key if the operator configured a distinct one on the dashboard.
   */
  verifyWebhookSignature(
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): boolean {
    const provided = pickHeader(headers, 'x-terminal-signature');
    const signingKey =
      this.config.get('TERMINAL_AFRICA_WEBHOOK_SECRET', { infer: true }) ??
      this.config.get('TERMINAL_AFRICA_SECRET_KEY', { infer: true });

    if (!signingKey) {
      const env = this.config.get('NODE_ENV', { infer: true });
      if (env !== 'production') {
        this.logger.warn(
          'No Terminal signing key set — skipping signature check (non-production only)',
        );
        return true;
      }
      return false;
    }
    if (!provided) return false;

    // Reproduce the docs' verifier: HMAC-SHA512 over JSON.stringify(parsed body).
    let canonical: string;
    try {
      canonical = JSON.stringify(JSON.parse(rawBody.toString('utf8')));
    } catch {
      return false;
    }
    const expectedHex = createHmac('sha512', signingKey)
      .update(canonical)
      .digest('hex');
    const a = Buffer.from(expectedHex);
    const b = Buffer.from(provided);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  parseWebhook(rawBody: Buffer): TrackingUpdate {
    const body = JSON.parse(rawBody.toString('utf8')) as {
      event?: string;
      data?: {
        shipment_id?: string;
        status?: string;
        events?: TerminalShipmentEvent[];
        delivery_date?: string;
      };
    };
    const d = body.data ?? {};
    // Latest event (if any) carries the freshest description/location.
    const latest = d.events && d.events.length ? d.events[d.events.length - 1] : undefined;
    return {
      shipmentId: d.shipment_id ?? 'unknown',
      status: mapTerminalEventToStatus(body.event, latest?.status ?? d.status),
      statusDetail: latest?.description,
      location: latest?.location,
      occurredAt: latest?.created_at ? new Date(latest.created_at) : new Date(),
    };
  }

  // -------- internals --------

  /**
   * Terminal's quote / shipment endpoints require precreated packaging +
   * address + parcel resources. Create all from the ShippingAddress/ShippingItem
   * inputs. The seller's warehouse is the ORIGIN; the customer is the
   * destination. Addresses are recreated per-call (cheap, never leaks across
   * tenants); packaging is cached process-wide.
   */
  private async bootstrapResources(
    input: Omit<CreateShipmentInput, 'selectedQuoteProviderId' | 'orderRef'>,
  ): Promise<{
    pickupAddressId: string;
    deliveryAddressId: string;
    parcelId: string;
    currency: string;
  }> {
    const currency = currencyForCountry(input.origin.country);
    const packagingId = await this.ensurePackaging();

    const [pickup, delivery] = await Promise.all([
      this.createAddress(this.toTerminalAddress(input.origin)),
      this.createAddress(this.toTerminalAddress(input.destination)),
    ]);

    // docs → "Create Parcel": items[] with packaging + weight_unit. Each item
    // needs name/description/type/quantity/weight/value/currency (Parcel Item).
    const parcel = await this.request<TerminalParcelData>('POST', '/parcels', {
      description: 'Order shipment',
      weight_unit: 'kg',
      packaging: packagingId,
      items: input.items.map<TerminalParcelItem>((it) => ({
        name: it.description,
        description: it.description,
        type: 'parcel',
        quantity: it.quantity,
        weight: it.weightKg,
        value: it.valueUsd,
        currency,
      })),
    });

    return {
      pickupAddressId: pickup.address_id,
      deliveryAddressId: delivery.address_id,
      parcelId: parcel.parcel_id,
      currency,
    };
  }

  /** Create-or-reuse a generic box packaging. docs → "Create Packaging"
   *  requires name/type/length/width/height/size_unit/weight/weight_unit. */
  private async ensurePackaging(): Promise<string> {
    if (this.cachedPackagingId) return this.cachedPackagingId;
    const pkg = await this.request<TerminalPackagingData>('POST', '/packaging', {
      name: 'Agent Default Box',
      type: 'box',
      length: 30,
      width: 25,
      height: 15,
      size_unit: 'cm',
      weight: 0.1,
      weight_unit: 'kg',
    });
    this.cachedPackagingId = pkg.packaging_id;
    return pkg.packaging_id;
  }

  private async createAddress(
    body: TerminalAddressIn,
  ): Promise<TerminalAddressData> {
    return this.request<TerminalAddressData>('POST', '/addresses', body);
  }

  private toTerminalAddress(a: {
    name: string;
    email?: string;
    phone: string;
    line1: string;
    line2?: string;
    city: string;
    state?: string;
    postalCode?: string;
    country: string;
  }): TerminalAddressIn {
    const [first, ...rest] = a.name.split(' ');
    return {
      first_name: first || a.name,
      last_name: rest.join(' ') || '-',
      email: a.email,
      phone: a.phone,
      line1: a.line1,
      line2: a.line2,
      city: a.city,
      // docs: state is REQUIRED for addresses. Fall back to city if missing so
      // a quote can still be produced (TShip validates state against its list).
      state: a.state ?? a.city,
      zip: a.postalCode,
      country: a.country.toUpperCase(),
    };
  }
}

function pickHeader(
  h: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const v = h[name] ?? h[name.toLowerCase()];
  if (Array.isArray(v)) return v[0];
  return v;
}

/** Heuristic: does this line1 look like a real street address (not the agent's
 *  quote-time placeholder)? Placeholders contain "to be confirmed" / are empty. */
function isRealStreetAddress(line1?: string): boolean {
  if (!line1) return false;
  const l = line1.trim().toLowerCase();
  if (l.length < 3) return false;
  if (l.includes('to be confirmed')) return false;
  if (l.includes('seller warehouse')) return false;
  if (l === '—' || l.startsWith('—')) return false;
  return true;
}

function parseDeliveryDays(text?: string): number {
  if (!text) return 0;
  const m = text.match(/(\d+)/g);
  if (!m || !m.length) return 0;
  const nums = m.map((s) => Number(s)).filter((n) => Number.isFinite(n));
  if (nums.length === 0) return 0;
  // "Within 5 days" / "1-3 days" → upper bound (conservative ETA).
  return nums[nums.length - 1];
}

function mapTerminalStatus(s?: string): TrackingStatus {
  if (!s) return 'PENDING';
  const k = s.toLowerCase();
  if (k.includes('delivered')) return 'DELIVERED';
  if (
    k.includes('transit') ||
    k.includes('shipped') ||
    k.includes('out for') ||
    k.includes('confirmed') ||
    k.includes('pickup')
  )
    return 'IN_TRANSIT';
  if (k.includes('cancel')) return 'CANCELLED';
  if (k.includes('fail') || k.includes('exception') || k.includes('return'))
    return 'EXCEPTION';
  return 'PENDING';
}

function mapTerminalEventToStatus(
  event?: string,
  status?: string,
): TrackingStatus {
  if (!event) return mapTerminalStatus(status);
  // docs → "Webhook Events": event names are dot-cased.
  switch (event) {
    case 'shipment.delivered':
      return 'DELIVERED';
    case 'shipment.in-transit':
      return 'IN_TRANSIT';
    case 'shipment.cancelled':
      return 'CANCELLED';
    case 'shipment.created':
    case 'shipment.updated':
      return mapTerminalStatus(status);
    default:
      return mapTerminalStatus(status);
  }
}

function currencyForCountry(country: string): string {
  switch (country.toUpperCase()) {
    case 'NG':
      return 'NGN';
    case 'KE':
      return 'KES';
    case 'GH':
      return 'GHS';
    case 'ZA':
      return 'ZAR';
    case 'UG':
      return 'UGX';
    case 'TZ':
      return 'TZS';
    case 'RW':
      return 'RWF';
    case 'EG':
      return 'EGP';
    default:
      return 'USD';
  }
}
