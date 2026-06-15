import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../generated/prisma/client';

import type { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { ShippingProviderRouter } from './shipping-provider.router';
import type {
  CreateShipmentInput,
  CreatedShipment,
  ShippingAddress,
  ShippingItem,
  ShippingQuote,
  TrackingUpdate,
} from './shipping-provider.interface';

const MAX_TRACKING_EVENTS_PER_SHIPMENT = 50;

interface PersistedTrackingEvent {
  status: TrackingUpdate['status'];
  statusDetail?: string;
  occurredAt: string;
  location?: string;
  recordedAt: string;
}

/**
 * Public-facing shipping facade. All callers (controller, webhook, agent
 * tools, queue workers) go through here so:
 *   - the per-tenant `shippingEnabled` gate is enforced in one place,
 *   - provider routing is centralized via ShippingProviderRouter,
 *   - shipments are persisted with origin/destination/items snapshots so
 *     later edits to the product catalog don't rewrite history.
 */
@Injectable()
export class ShippingService {
  private readonly logger = new Logger(ShippingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly router: ShippingProviderRouter,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  // ---------------------------------------------------------------------------
  // quote / book / track
  // ---------------------------------------------------------------------------

  async quote(
    businessId: string,
    input: Omit<CreateShipmentInput, 'selectedQuoteProviderId' | 'orderRef'>,
  ): Promise<ShippingQuote[]> {
    await this.assertShippingEnabled(businessId);
    // The seller's warehouse is ALWAYS the origin — never trust the caller's
    // origin (the agent tool passes a placeholder it can't know).
    const origin = await this.resolveWarehouseOrigin(businessId);
    const quotes = await this.router.getQuotesForBusiness(businessId, {
      ...input,
      origin,
    });
    return this.applyMarkup(quotes);
  }

  /**
   * Platform shipping markup. The platform settles shipping (pays the carrier)
   * and keeps what the customer pays, so this markup is platform margin + a
   * buffer for the FLW processing fee on the shipping portion and quote→booking
   * rate drift. SHIPPING_MARKUP_PERCENT=0 → pure pass-through. Applied to the
   * quoted rate only — booking selects the carrier by rate id and the carrier
   * still bills its real rate, so it is never double-applied.
   */
  private applyMarkup(quotes: ShippingQuote[]): ShippingQuote[] {
    const pct = this.config.get('SHIPPING_MARKUP_PERCENT', { infer: true }) ?? 0;
    if (!pct) return quotes;
    const factor = 1 + pct / 100;
    return quotes.map((q) => ({
      ...q,
      amount: Math.round(q.amount * factor * 100) / 100,
    }));
  }

  async book(
    businessId: string,
    input: CreateShipmentInput,
  ): Promise<CreatedShipment & { id: string }> {
    await this.assertShippingEnabled(businessId);

    // Origin is the seller warehouse; items prefer the real order line items
    // (so parcel weight/value reflect the actual products, not the agent's
    // placeholder). Falls back to whatever the caller supplied.
    const origin = await this.resolveWarehouseOrigin(businessId);
    const items = input.orderRef
      ? await this.itemsFromOrder(businessId, input.orderRef, input.items)
      : input.items;
    const resolvedInput: CreateShipmentInput = { ...input, origin, items };

    const provider = await this.router.resolveForBusiness(businessId);
    const created = await provider.createShipment(resolvedInput);

    // The provider's created.amount may be 0 (TShip's pickup response doesn't
    // echo the rate). When we have a quoted rate in hand (selectedQuoteProviderId
    // carried the rate), prefer the order's persisted shippingAmount; else the
    // provider amount.
    const amount = created.amount > 0
      ? created.amount
      : await this.shippingAmountForOrder(input.orderRef);

    // Persist a shipment row so the dashboard, webhooks, and agent can all
    // look it up later. Snapshots are stored as JSON (Prisma `Json` field).
    const shipment = await this.prisma.shipment.create({
      data: {
        businessId,
        orderId: input.orderRef ?? null,
        providerId: provider.id,
        providerShipmentId: created.shipmentId,
        trackingNumber: created.trackingNumber,
        labelUrl: created.labelUrl,
        amount: new Prisma.Decimal(amount),
        currency: created.currency,
        estimatedDeliveryAt: created.estimatedDeliveryAt,
        originSnapshot: origin as unknown as Prisma.InputJsonValue,
        destinationSnapshot: input.destination as unknown as Prisma.InputJsonValue,
        itemsSnapshot: items as unknown as Prisma.InputJsonValue,
      },
    });

    this.logger.log(
      `Shipment booked: ${shipment.id} (${provider.id}/${created.shipmentId}) for ${businessId}`,
    );
    return { ...created, amount, id: shipment.id };
  }

  /**
   * Owner-driven fulfilment: after the customer paid and the owner packed the
   * order, book the carrier pickup from the dashboard. Re-quotes warehouse →
   * destination using the order's real line items, picks the rate matching what
   * the customer paid for (by carrier label) else the cheapest, and books —
   * linking the shipment to the order. Rejects if the order isn't this tenant's,
   * isn't paid, or already has a shipment.
   */
  async arrangePickupForOrder(
    businessId: string,
    orderId: string,
    destination: ShippingAddress,
  ): Promise<CreatedShipment & { id: string }> {
    await this.assertShippingEnabled(businessId);

    const order = await this.prisma.order.findFirst({
      where: { id: orderId, businessId },
      select: { id: true, paymentStatus: true, shippingLabel: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.paymentStatus !== 'PAID') {
      throw new BadRequestException(
        'Order is not paid yet — arrange pickup after payment.',
      );
    }
    const existing = await this.prisma.shipment.findFirst({
      where: { businessId, orderId },
      select: { trackingNumber: true },
    });
    if (existing) {
      throw new BadRequestException(
        `Pickup already arranged for this order (tracking ${existing.trackingNumber}).`,
      );
    }

    // quote() and book() both override origin with the seller warehouse, so the
    // origin here is just a placeholder to satisfy the input shape.
    const placeholderOrigin: ShippingAddress = {
      name: 'Warehouse',
      phone: '0000000000',
      line1: 'Warehouse',
      city: 'Lagos',
      country: 'NG',
    };
    const items = await this.itemsFromOrder(businessId, orderId, []);
    const quotes = await this.quote(businessId, {
      origin: placeholderOrigin,
      destination,
      items,
    });
    if (!quotes.length) {
      throw new BadRequestException(
        'No shipping rates available for this destination right now.',
      );
    }
    const chosen =
      (order.shippingLabel
        ? quotes.find((q) => q.serviceName === order.shippingLabel)
        : undefined) ??
      quotes.reduce((a, b) => (b.amount < a.amount ? b : a));

    return this.book(businessId, {
      origin: placeholderOrigin,
      destination,
      items,
      selectedQuoteProviderId: chosen.providerId,
      orderRef: orderId,
    });
  }

  /** Pull fresh tracking from the provider, dedup against persisted events,
   *  update the shipment row, and return the latest events. */
  async refreshTracking(
    businessId: string,
    shipmentDbId: string,
  ): Promise<TrackingUpdate[]> {
    const shipment = await this.prisma.shipment.findFirst({
      where: { id: shipmentDbId, businessId },
    });
    if (!shipment) {
      throw new NotFoundException('Shipment not found');
    }

    const provider = this.router.resolveByProviderId(shipment.providerId);
    const fresh = await provider.getTracking(shipment.providerShipmentId);

    // Merge with persisted events, dedup by (status, occurredAt).
    const existing = parseTrackingEvents(shipment.trackingEvents);
    const merged = mergeEvents(existing, fresh);

    const latestStatus = pickLatestStatus(merged) ?? shipment.status;

    await this.prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        trackingEvents: serializeEvents(merged) as unknown as Prisma.InputJsonValue,
        status: latestStatus,
        lastTrackedAt: new Date(),
      },
    });

    return fresh;
  }

  async listForTenant(
    businessId: string,
    opts: { page: number; limit: number },
  ) {
    const page = Math.max(1, opts.page);
    const limit = Math.min(100, Math.max(1, opts.limit));
    const [items, total] = await Promise.all([
      this.prisma.shipment.findMany({
        where: { businessId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.shipment.count({ where: { businessId } }),
    ]);
    return { items, page, limit, total };
  }

  async getForTenant(businessId: string, shipmentDbId: string) {
    const s = await this.prisma.shipment.findFirst({
      where: { id: shipmentDbId, businessId },
    });
    if (!s) {
      throw new NotFoundException('Shipment not found');
    }
    return s;
  }

  // ---------------------------------------------------------------------------
  // webhook recorder
  // ---------------------------------------------------------------------------

  /**
   * Called by ShippingWebhookController after signature verification + parse.
   * Locates the Shipment by (providerId, providerShipmentId), dedups the
   * tracking event, updates status, and returns whether this was a NEW
   * DELIVERED transition (callers use that to enqueue notifications).
   */
  async recordWebhookUpdate(
    providerId: string,
    update: TrackingUpdate,
  ): Promise<{ firstDelivery: boolean; shipmentId?: string; orderId?: string | null }> {
    const shipment = await this.prisma.shipment.findFirst({
      where: {
        providerId,
        providerShipmentId: update.shipmentId,
      },
    });
    if (!shipment) {
      this.logger.warn(
        `Webhook for unknown shipment: ${providerId}/${update.shipmentId}`,
      );
      return { firstDelivery: false };
    }

    const existing = parseTrackingEvents(shipment.trackingEvents);
    const dedupKey = (e: { status: string; occurredAt: string }) =>
      `${e.status}|${e.occurredAt}`;
    const seen = new Set(existing.map(dedupKey));
    const key = dedupKey({
      status: update.status,
      occurredAt: update.occurredAt.toISOString(),
    });
    if (seen.has(key)) {
      this.logger.debug(
        `Duplicate tracking event ignored for shipment ${shipment.id}`,
      );
      return {
        firstDelivery: false,
        shipmentId: shipment.id,
        orderId: shipment.orderId,
      };
    }

    const wasDelivered = shipment.status === 'DELIVERED';
    const isDelivered = update.status === 'DELIVERED';

    const merged = mergeEvents(existing, [update]);
    await this.prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        trackingEvents: serializeEvents(merged) as unknown as Prisma.InputJsonValue,
        status: update.status,
        lastTrackedAt: new Date(),
      },
    });

    return {
      firstDelivery: isDelivered && !wasDelivered,
      shipmentId: shipment.id,
      orderId: shipment.orderId,
    };
  }

  // ---------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------

  private async assertShippingEnabled(businessId: string): Promise<void> {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: { shippingEnabled: true },
    });
    if (!biz.shippingEnabled) {
      throw new BadRequestException(
        'Shipping not enabled. Enable shipping in your dashboard first.',
      );
    }
  }

  /**
   * Build the ORIGIN address from the seller's warehouse fields. Throws a
   * BadRequestException if the warehouse address is incomplete — a live quote
   * is impossible without a real pickup point.
   */
  private async resolveWarehouseOrigin(
    businessId: string,
  ): Promise<ShippingAddress> {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        businessName: true,
        warehouseName: true,
        warehousePhone: true,
        warehouseEmail: true,
        warehouseLine1: true,
        warehouseLine2: true,
        warehouseCity: true,
        warehouseState: true,
        warehouseCountry: true,
        warehousePostalCode: true,
      },
    });

    const missing: string[] = [];
    if (!biz.warehousePhone) missing.push('phone');
    if (!biz.warehouseLine1) missing.push('street address');
    if (!biz.warehouseCity) missing.push('city');
    if (!biz.warehouseState) missing.push('state');
    if (missing.length) {
      throw new BadRequestException(
        `Pickup/warehouse address is incomplete (missing ${missing.join(', ')}). ` +
          'Set it under Settings → Shipping before quoting shipping.',
      );
    }

    return {
      name: biz.warehouseName ?? biz.businessName,
      email: biz.warehouseEmail ?? undefined,
      phone: biz.warehousePhone!,
      line1: biz.warehouseLine1!,
      line2: biz.warehouseLine2 ?? undefined,
      city: biz.warehouseCity!,
      state: biz.warehouseState ?? undefined,
      postalCode: biz.warehousePostalCode ?? undefined,
      country: (biz.warehouseCountry ?? 'NG').toUpperCase(),
    };
  }

  /**
   * Derive parcel items from a real order's line items so the parcel weight
   * (Σ weightKg × qty) and declared value (Σ unitPrice × qty) reflect the
   * actual products. Falls back to the caller-supplied items if the order can't
   * be resolved (e.g. order created in another flow).
   */
  private async itemsFromOrder(
    businessId: string,
    orderId: string,
    fallback: ShippingItem[],
  ): Promise<ShippingItem[]> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, businessId },
      select: { items: true },
    });
    if (!order || order.items.length === 0) return fallback;

    const productIds = order.items.map((i) => i.productId);
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, businessId },
      select: { id: true, weightKg: true },
    });
    const weightById = new Map(products.map((p) => [p.id, p.weightKg]));

    return order.items.map<ShippingItem>((it) => ({
      description: it.productName,
      quantity: it.quantity,
      weightKg: weightById.get(it.productId) ?? 0.5,
      valueUsd: Number(it.unitPrice),
      sku: undefined,
    }));
  }

  // ---------------------------------------------------------------------------
  // seller settings (warehouse / shippingEnabled / product weight)
  // ---------------------------------------------------------------------------

  async getSettings(businessId: string) {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        shippingEnabled: true,
        warehouseName: true,
        warehousePhone: true,
        warehouseEmail: true,
        warehouseLine1: true,
        warehouseLine2: true,
        warehouseCity: true,
        warehouseState: true,
        warehouseCountry: true,
        warehousePostalCode: true,
        // For prefill suggestions only (not the saved warehouse values).
        businessName: true,
        ownerEmail: true,
        ownerPhone: true,
        country: true,
      },
    });

    const { businessName, ownerEmail, ownerPhone, country, ...warehouse } = biz;
    return {
      ...warehouse,
      // Suggested defaults the UI can pre-fill into empty fields so the seller
      // types less. These are NOT saved until the seller submits — the actual
      // shipping origin still comes from the persisted warehouse* fields.
      suggestions: {
        warehouseName: businessName,
        warehouseEmail: ownerEmail,
        warehousePhone: ownerPhone,
        warehouseCountry: (country ?? 'NG').toUpperCase(),
      },
    };
  }

  async updateSettings(
    businessId: string,
    dto: {
      shippingEnabled?: boolean;
      warehouseName?: string;
      warehousePhone?: string;
      warehouseEmail?: string;
      warehouseLine1?: string;
      warehouseLine2?: string;
      warehouseCity?: string;
      warehouseState?: string;
      warehouseCountry?: string;
      warehousePostalCode?: string;
    },
  ) {
    // If enabling shipping, require a usable warehouse address (either already
    // saved or supplied in this same request).
    if (dto.shippingEnabled === true) {
      const current = await this.prisma.business.findUniqueOrThrow({
        where: { id: businessId },
        select: {
          warehousePhone: true,
          warehouseLine1: true,
          warehouseCity: true,
          warehouseState: true,
        },
      });
      const phone = dto.warehousePhone ?? current.warehousePhone;
      const line1 = dto.warehouseLine1 ?? current.warehouseLine1;
      const city = dto.warehouseCity ?? current.warehouseCity;
      const state = dto.warehouseState ?? current.warehouseState;
      if (!phone || !line1 || !city || !state) {
        throw new BadRequestException(
          'Add a complete pickup address (phone, street, city, state) before enabling shipping.',
        );
      }
    }

    const updated = await this.prisma.business.update({
      where: { id: businessId },
      data: {
        ...(dto.shippingEnabled !== undefined && {
          shippingEnabled: dto.shippingEnabled,
        }),
        ...(dto.warehouseName !== undefined && { warehouseName: dto.warehouseName }),
        ...(dto.warehousePhone !== undefined && { warehousePhone: dto.warehousePhone }),
        ...(dto.warehouseEmail !== undefined && { warehouseEmail: dto.warehouseEmail }),
        ...(dto.warehouseLine1 !== undefined && { warehouseLine1: dto.warehouseLine1 }),
        ...(dto.warehouseLine2 !== undefined && { warehouseLine2: dto.warehouseLine2 }),
        ...(dto.warehouseCity !== undefined && { warehouseCity: dto.warehouseCity }),
        ...(dto.warehouseState !== undefined && { warehouseState: dto.warehouseState }),
        ...(dto.warehouseCountry !== undefined && {
          warehouseCountry: dto.warehouseCountry.toUpperCase(),
        }),
        ...(dto.warehousePostalCode !== undefined && {
          warehousePostalCode: dto.warehousePostalCode,
        }),
      },
      select: {
        shippingEnabled: true,
        warehouseName: true,
        warehousePhone: true,
        warehouseEmail: true,
        warehouseLine1: true,
        warehouseLine2: true,
        warehouseCity: true,
        warehouseState: true,
        warehouseCountry: true,
        warehousePostalCode: true,
      },
    });
    return updated;
  }

  /** Set one product's shipping weight (kg), enforcing tenant ownership. */
  async setProductWeight(
    businessId: string,
    productId: string,
    weightKg: number,
  ): Promise<{ id: string; weightKg: number }> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found');
    const updated = await this.prisma.product.update({
      where: { id: productId },
      data: { weightKg },
      select: { id: true, weightKg: true },
    });
    return updated;
  }

  /** Read the persisted shippingAmount off an order (folded in at checkout). */
  private async shippingAmountForOrder(
    orderId?: string,
  ): Promise<number> {
    if (!orderId) return 0;
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { shippingAmount: true },
    });
    return order?.shippingAmount ? Number(order.shippingAmount) : 0;
  }

  /**
   * Quote shipping for a not-yet-created order, given the customer's
   * destination. Used by the payment flow to fold a shipping fee into the order
   * total. Origin = warehouse; items = the products being ordered (weight from
   * Product.weightKg, declared value from unit price × qty).
   *
   * Returns the cheapest quote (or null when shipping is disabled / no rate).
   * Never throws — callers treat a null/absent quote as "no shipping fee".
   */
  async quoteForOrderItems(
    businessId: string,
    destination: ShippingAddress,
    items: ShippingItem[],
  ): Promise<ShippingQuote | null> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { shippingEnabled: true },
    });
    if (!biz?.shippingEnabled) return null;

    try {
      const origin = await this.resolveWarehouseOrigin(businessId);
      const quotes = await this.router.getQuotesForBusiness(businessId, {
        origin,
        destination,
        items,
      });
      if (!quotes.length) return null;
      return quotes.reduce((cheapest, q) =>
        q.amount < cheapest.amount ? q : cheapest,
      );
    } catch (err) {
      this.logger.warn(
        `quoteForOrderItems failed for ${businessId}: ${(err as Error).message}`,
      );
      return null;
    }
  }
}

// ---------- pure event helpers ----------

function parseTrackingEvents(raw: Prisma.JsonValue): PersistedTrackingEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: PersistedTrackingEvent[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, Prisma.JsonValue>;
    const status =
      typeof e.status === 'string'
        ? (e.status as PersistedTrackingEvent['status'])
        : 'PENDING';
    const statusDetail = typeof e.statusDetail === 'string' ? e.statusDetail : undefined;
    const occurredAt =
      typeof e.occurredAt === 'string' ? e.occurredAt : new Date().toISOString();
    const location = typeof e.location === 'string' ? e.location : undefined;
    const recordedAt =
      typeof e.recordedAt === 'string' ? e.recordedAt : new Date().toISOString();
    out.push({ status, statusDetail, occurredAt, location, recordedAt });
  }
  return out;
}

function mergeEvents(
  existing: PersistedTrackingEvent[],
  fresh: TrackingUpdate[],
): PersistedTrackingEvent[] {
  const key = (e: { status: string; occurredAt: string }) =>
    `${e.status}|${e.occurredAt}`;
  const seen = new Set(existing.map(key));
  const now = new Date().toISOString();
  const additions: PersistedTrackingEvent[] = [];
  for (const f of fresh) {
    const occurredAt = f.occurredAt.toISOString();
    const k = key({ status: f.status, occurredAt });
    if (seen.has(k)) continue;
    seen.add(k);
    additions.push({
      status: f.status,
      statusDetail: f.statusDetail,
      occurredAt,
      location: f.location,
      recordedAt: now,
    });
  }
  const all = [...existing, ...additions];
  // Trim to the most recent N to keep the JSON column bounded.
  all.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  return all.slice(-MAX_TRACKING_EVENTS_PER_SHIPMENT);
}

function serializeEvents(events: PersistedTrackingEvent[]): PersistedTrackingEvent[] {
  return events;
}

function pickLatestStatus(
  events: PersistedTrackingEvent[],
): TrackingUpdate['status'] | undefined {
  if (events.length === 0) return undefined;
  const latest = events[events.length - 1];
  return latest.status;
}
