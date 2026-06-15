/**
 * Provider-agnostic shipping contract (P13 — Phase-2 logistics).
 *
 * MVP has two implementations:
 *  - TerminalProvider  → African sellers (Nigeria has real local last-mile;
 *                        other AF countries fall back to Aramex / DHL Express)
 *  - EasyshipProvider  → rest of world
 *
 * Routed by `ShippingProviderRouter` keyed on `Business.country`. Same pattern
 * as P9's PAYMENT_PROVIDER → FlutterwaveProvider / Stripe Connect split (§15).
 *
 * Money note: `amount` is always in MAJOR units (e.g. Naira, USD), never minor.
 * Country codes are ISO 3166-1 alpha-2 (NG, US, GB, …).
 */

/** DI token so the module can bind the router to this interface. */
export const SHIPPING_PROVIDER = Symbol('SHIPPING_PROVIDER');

export interface ShippingAddress {
  name: string;
  email?: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode?: string;
  country: string; // ISO alpha-2
}

export interface ShippingItem {
  description: string;
  quantity: number;
  weightKg: number;
  valueUsd: number; // for customs; providers convert as needed
  sku?: string;
}

export interface ShippingQuote {
  providerId: string; // identifier we round-trip back to createShipment
  serviceName: string; // e.g. "DHL Express Worldwide"
  amount: number;
  currency: string;
  estimatedDeliveryDays: number;
  trackingAvailable: boolean;
  raw: unknown; // full provider response, opaque to caller
}

export interface CreateShipmentInput {
  origin: ShippingAddress;
  destination: ShippingAddress;
  items: ShippingItem[];
  /** From a prior getQuotes() call; identifies which rate to book. */
  selectedQuoteProviderId?: string;
  /** Your order ID — round-trips as provider metadata so we can correlate webhooks. */
  orderRef?: string;
}

export interface CreatedShipment {
  shipmentId: string; // provider's shipment id
  trackingNumber: string;
  labelUrl: string; // PDF/image to print
  amount: number;
  currency: string;
  estimatedDeliveryAt?: Date;
}

export type TrackingStatus =
  | 'PENDING'
  | 'IN_TRANSIT'
  | 'DELIVERED'
  | 'EXCEPTION'
  | 'CANCELLED';

export interface TrackingUpdate {
  shipmentId: string; // provider's shipment id (matches CreatedShipment.shipmentId)
  status: TrackingStatus;
  statusDetail?: string;
  occurredAt: Date;
  location?: string;
}

export interface ShippingProvider {
  /** 'terminal' | 'easyship' | 'mock' — round-tripped onto Shipment.providerId. */
  readonly id: 'terminal' | 'easyship' | 'mock';

  getQuotes(
    input: Omit<CreateShipmentInput, 'selectedQuoteProviderId' | 'orderRef'>,
  ): Promise<ShippingQuote[]>;

  createShipment(input: CreateShipmentInput): Promise<CreatedShipment>;

  getTracking(shipmentId: string): Promise<TrackingUpdate[]>;

  /** Constant-time check of the provider's webhook signature header(s). */
  verifyWebhookSignature(
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): boolean;

  /** Parse the verified webhook into a TrackingUpdate the controller persists. */
  parseWebhook(rawBody: Buffer): TrackingUpdate;
}
