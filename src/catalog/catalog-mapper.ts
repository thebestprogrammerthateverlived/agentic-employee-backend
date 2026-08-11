// Pure mapping between our Product rows and Meta Commerce catalog items.
// No DI / no I/O so it's trivially unit-testable and shared by the sync service.
// Meta item field names + formats verified online 2026-07-16 (items_batch ref).

import type {
  MetaCatalogItemData,
  MetaItemsBatchRequest,
} from '../whatsapp/meta-graph.service';

// Minimal Product shape the mapper needs (a subset of the Prisma model).
export interface SyncableProduct {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  price: unknown; // Prisma Decimal | number | string
  stockCount: number;
  imageUrl: string | null;
  isActive: boolean;
  metaRetailerId: string | null;
}

/**
 * ISO-4217 currency for a seller country. Only NGN + USD are wired today (the
 * Flutterwave setup-fee region logic), mirroring PaymentAccountService. NG→NGN,
 * everything else→USD. Extend when more payout regions land.
 */
export function currencyForCountry(country: string | null | undefined): string {
  return (country ?? 'NG').toUpperCase() === 'NG' ? 'NGN' : 'USD';
}

/** Meta price string: "<amount> <ISO-4217>", e.g. "45000.00 NGN". */
export function formatMetaPrice(price: unknown, currency: string): string {
  const n = Number(price);
  return `${Number.isFinite(n) ? n.toFixed(2) : '0.00'} ${currency}`;
}

/**
 * The retailer id we publish for a product. We are the source of truth, so for
 * products we create in Meta this is the stable Product.id; an imported catalog
 * keeps the seller's original retailer id (captured on metaRetailerId).
 */
export function retailerIdFor(p: SyncableProduct): string {
  return p.metaRetailerId ?? p.id;
}

/**
 * Best-effort parse of Meta's returned price back to a number (reconcile path).
 * GET /products returns a formatted string (e.g. "₦45,000.00" or "45000 NGN"),
 * so strip everything but digits + a single decimal point. Returns null when it
 * can't produce a sane positive number.
 */
export function parseMetaPriceToNumber(price: string | undefined | null): number | null {
  if (!price) return null;
  const cleaned = String(price).replace(/[^0-9.]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Map a Product to a Meta catalog CREATE/UPDATE request. Returns null when the
 * product can't be represented (Meta requires an image on a catalog item) — the
 * caller counts these so the dashboard can nudge the seller to add photos. Such
 * products are still sellable via the AI chat flow, just not the native cart.
 */
export function productToItemRequest(
  p: SyncableProduct,
  opts: { currency: string; link: string; brand: string; method?: 'CREATE' | 'UPDATE' },
): MetaItemsBatchRequest | null {
  if (!p.imageUrl) return null;
  const data: MetaCatalogItemData = {
    id: retailerIdFor(p),
    title: p.name.slice(0, 100),
    description: (p.description ?? p.name).slice(0, 5000),
    link: opts.link,
    image: [{ url: p.imageUrl }],
    price: formatMetaPrice(p.price, opts.currency),
    brand: (p.category?.trim() || opts.brand || 'Store').slice(0, 100),
    availability: p.isActive && p.stockCount > 0 ? 'in stock' : 'out of stock',
    condition: 'new',
  };
  // allow_upsert defaults true on items_batch, so UPDATE creates-or-updates.
  return { method: opts.method ?? 'UPDATE', data };
}

export function deleteItemRequest(retailerId: string): MetaItemsBatchRequest {
  return { method: 'DELETE', data: { id: retailerId } };
}
