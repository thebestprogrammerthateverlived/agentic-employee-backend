import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import {
  MetaGraphService,
  type MetaCatalogProduct,
  type MetaItemsBatchRequest,
} from '../whatsapp/meta-graph.service';
import {
  currencyForCountry,
  deleteItemRequest,
  parseMetaPriceToNumber,
  productToItemRequest,
  type SyncableProduct,
} from './catalog-mapper';

// Our platform is the source of truth for products (decided 2026-07-16). We
// MIRROR MANAGED inventory up to the seller's Meta Commerce catalog so the native
// WhatsApp cart works, and match inbound `order` (cart) webhooks back to Product
// rows by metaRetailerId. Meta has no real-time "catalog changed" webhook, so
// Meta-side edits are caught by (a) a just-in-time pull at order time and (b) an
// hourly reconcile. See memory project_meta_catalog_sync_mechanics.

// The fields the sync + resolve paths select from Product.
const PRODUCT_SELECT = {
  id: true,
  name: true,
  description: true,
  category: true,
  price: true,
  stockCount: true,
  imageUrl: true,
  isActive: true,
  metaRetailerId: true,
} as const;

type ProductRow = Prisma.ProductGetPayload<{ select: typeof PRODUCT_SELECT }>;

interface SellerCatalogCtx {
  token: string;
  wabaId: string;
  businessMetaId: string | null;
  phoneNumberId: string | null;
  catalogId: string | null;
  country: string | null;
  businessName: string;
}

const ITEMS_BATCH_CHUNK = 1000; // Meta allows ≤5000; our catalog cap is 500.

@Injectable()
export class CatalogSyncService {
  private readonly logger = new Logger(CatalogSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly meta: MetaGraphService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  /**
   * Resolve a connected seller's Graph context (decrypted token + Meta ids).
   * Returns null when the seller hasn't connected WhatsApp — every catalog op is
   * a safe no-op in that case.
   */
  private async getSellerCtx(businessId: string): Promise<SellerCatalogCtx | null> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        whatsappTokenEnc: true,
        whatsappWabaId: true,
        whatsappBusinessId: true,
        whatsappPhoneNumberId: true,
        metaCatalogId: true,
        country: true,
        businessName: true,
      },
    });
    if (!biz?.whatsappTokenEnc || !biz.whatsappWabaId) return null;
    let token: string;
    try {
      token = this.encryption.decrypt(biz.whatsappTokenEnc);
    } catch (err) {
      this.logger.warn(`[catalog ${businessId}] token decrypt failed: ${(err as Error).message}`);
      return null;
    }
    return {
      token,
      wabaId: biz.whatsappWabaId,
      businessMetaId: biz.whatsappBusinessId,
      phoneNumberId: biz.whatsappPhoneNumberId,
      catalogId: biz.metaCatalogId,
      country: biz.country,
      businessName: biz.businessName,
    };
  }

  /**
   * Ensure the seller has a Meta catalog linked to their WABA (and cart enabled),
   * persisting its id on Business.metaCatalogId. Order of preference:
   *   1. Already stored metaCatalogId.
   *   2. A catalog already connected to their WABA (adopt it — don't rebuild).
   *   3. Create a fresh catalog under their Meta business + connect it.
   * Returns the catalog id, or null if the seller isn't connected / it failed.
   */
  async ensureCatalog(businessId: string): Promise<string | null> {
    const ctx = await this.getSellerCtx(businessId);
    if (!ctx) return null;
    if (ctx.catalogId) return ctx.catalogId;

    const graphCtx = { wabaId: ctx.wabaId, accessToken: ctx.token };
    let catalogId: string | undefined;

    // 2. Adopt an already-connected catalog (seller may have built one already).
    try {
      const connected = await this.meta.listWabaCatalogs(graphCtx);
      catalogId = connected.data?.[0]?.id;
    } catch (err) {
      this.logger.warn(`[catalog ${businessId}] listWabaCatalogs failed: ${(err as Error).message}`);
    }

    // 3. Create + connect a new catalog.
    if (!catalogId && ctx.businessMetaId) {
      try {
        const created = await this.meta.createCatalog(
          ctx.businessMetaId,
          `${ctx.businessName} — WhatsApp`,
          ctx.token,
        );
        catalogId = created.id;
        await this.meta.connectCatalogToWaba(graphCtx, catalogId);
      } catch (err) {
        this.logger.error(`[catalog ${businessId}] create/connect failed: ${(err as Error).message}`);
      }
    }

    if (!catalogId) return null;

    // Enable the in-chat cart + storefront icon for the number (best-effort).
    if (ctx.phoneNumberId) {
      try {
        await this.meta.setCommerceSettings(ctx.phoneNumberId, ctx.token, {
          isCartEnabled: true,
          isCatalogVisible: true,
        });
      } catch (err) {
        this.logger.warn(`[catalog ${businessId}] setCommerceSettings failed: ${(err as Error).message}`);
      }
    }

    await this.prisma.business.update({
      where: { id: businessId },
      data: { metaCatalogId: catalogId },
    });
    return catalogId;
  }

  /**
   * Push products up to the seller's Meta catalog (create-or-update). When
   * productIds is omitted, pushes every active product. Products without an image
   * are skipped (Meta requires one) but remain sellable via the AI chat flow.
   */
  async pushProducts(
    businessId: string,
    productIds?: string[],
  ): Promise<{ pushed: number; skipped: number }> {
    const ctx = await this.getSellerCtx(businessId);
    if (!ctx) return { pushed: 0, skipped: 0 };
    const catalogId = ctx.catalogId ?? (await this.ensureCatalog(businessId));
    if (!catalogId) return { pushed: 0, skipped: 0 };

    const products = await this.prisma.product.findMany({
      where: {
        businessId,
        ...(productIds?.length ? { id: { in: productIds } } : { isActive: true }),
      },
      select: PRODUCT_SELECT,
    });

    const link = this.config.get('FRONTEND_URL', { infer: true }) ?? 'https://agentemployee.app';
    const currency = currencyForCountry(ctx.country);
    const requests: MetaItemsBatchRequest[] = [];
    const pushedIds: string[] = [];
    let skipped = 0;

    for (const p of products) {
      const req = productToItemRequest(p as SyncableProduct, {
        currency,
        link,
        brand: ctx.businessName,
      });
      if (!req) {
        skipped++;
        continue;
      }
      requests.push(req);
      pushedIds.push(p.id);
    }

    if (!requests.length) {
      if (skipped) {
        this.logger.log(`[catalog ${businessId}] nothing to push (${skipped} without images)`);
      }
      return { pushed: 0, skipped };
    }

    for (let i = 0; i < requests.length; i += ITEMS_BATCH_CHUNK) {
      const chunk = requests.slice(i, i + ITEMS_BATCH_CHUNK);
      await this.meta.pushCatalogItems(catalogId, ctx.token, chunk);
    }

    // Backfill metaRetailerId (== id for products we own) + stamp metaSyncedAt.
    await this.prisma.$executeRaw`
      UPDATE "Product"
         SET "metaRetailerId" = COALESCE("metaRetailerId", "id"),
             "metaSyncedAt" = NOW()
       WHERE "businessId" = ${businessId}
         AND "id" IN (${Prisma.join(pushedIds)})
    `;

    this.logger.log(`[catalog ${businessId}] pushed ${pushedIds.length}, skipped ${skipped}`);
    return { pushed: pushedIds.length, skipped };
  }

  /** Remove products from the Meta catalog by retailer id (on delete/deactivate). */
  async deleteFromCatalog(businessId: string, retailerIds: string[]): Promise<void> {
    if (!retailerIds.length) return;
    const ctx = await this.getSellerCtx(businessId);
    if (!ctx?.catalogId) return;
    const requests = retailerIds.map(deleteItemRequest);
    for (let i = 0; i < requests.length; i += ITEMS_BATCH_CHUNK) {
      try {
        await this.meta.pushCatalogItems(ctx.catalogId, ctx.token, requests.slice(i, i + ITEMS_BATCH_CHUNK));
      } catch (err) {
        this.logger.warn(`[catalog ${businessId}] delete batch failed: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Map inbound cart items (product_retailer_id) → our Product rows. Matches on
   * metaRetailerId first, then falls back to Product.id (covers products pushed
   * with retailer_id == id before the backfill ran). businessId-scoped, so a
   * cart can never resolve to another tenant's products.
   */
  async resolveOrderItems(
    businessId: string,
    items: { productRetailerId: string; quantity: number }[],
  ): Promise<{
    resolved: { product: ProductRow; quantity: number }[];
    unmatched: string[];
  }> {
    const retailerIds = [...new Set(items.map((i) => i.productRetailerId))];
    if (!retailerIds.length) return { resolved: [], unmatched: [] };

    const products = await this.prisma.product.findMany({
      where: {
        businessId,
        OR: [{ metaRetailerId: { in: retailerIds } }, { id: { in: retailerIds } }],
      },
      select: PRODUCT_SELECT,
    });

    const byKey = new Map<string, ProductRow>();
    for (const p of products) {
      if (p.metaRetailerId) byKey.set(p.metaRetailerId, p);
      byKey.set(p.id, p);
    }

    const resolved: { product: ProductRow; quantity: number }[] = [];
    const unmatched: string[] = [];
    for (const it of items) {
      const p = byKey.get(it.productRetailerId);
      if (p) resolved.push({ product: p, quantity: Math.max(1, it.quantity) });
      else unmatched.push(it.productRetailerId);
    }
    return { resolved, unmatched };
  }

  /**
   * Pull the catalog from Meta and update our prices where a seller edited them
   * on Meta's side. Best-effort (Meta prices come back as formatted strings). Our
   * platform stays master, but this is the safety net the source-of-truth decision
   * calls for — and the JIT call before checkout makes "our price" equal what the
   * customer just saw. Pass retailerIds to reconcile only the ordered items (JIT);
   * omit to reconcile the whole catalog (hourly).
   */
  async reconcile(
    businessId: string,
    retailerIds?: string[],
  ): Promise<{ updated: number }> {
    const ctx = await this.getSellerCtx(businessId);
    if (!ctx?.catalogId) return { updated: 0 };

    const wanted = retailerIds?.length ? new Set(retailerIds) : null;
    let updated = 0;

    // Prefetch our products so we can diff without an N+1.
    const ours = await this.prisma.product.findMany({
      where: { businessId },
      select: { id: true, price: true, metaRetailerId: true },
    });
    const ourByKey = new Map<string, { id: string; price: unknown }>();
    for (const p of ours) {
      if (p.metaRetailerId) ourByKey.set(p.metaRetailerId, p);
      ourByKey.set(p.id, p);
    }

    // Collect Meta products to diff. A TARGETED check (retailerIds given, e.g. the
    // just-in-time pull at checkout) is ONE fast filtered call; the hourly sweep
    // pages the whole catalog.
    const metaProducts: MetaCatalogProduct[] = [];
    if (wanted) {
      try {
        const res = await this.meta.getCatalogProductsByRetailerIds(
          ctx.catalogId,
          ctx.token,
          [...wanted],
        );
        metaProducts.push(...(res.data ?? []));
      } catch (err) {
        this.logger.warn(`[catalog ${businessId}] targeted reconcile failed: ${(err as Error).message}`);
      }
    } else {
      let after: string | undefined;
      for (let page = 0; page < 20; page++) {
        let res: Awaited<ReturnType<MetaGraphService['getCatalogProducts']>>;
        try {
          res = await this.meta.getCatalogProducts(ctx.catalogId, ctx.token, { after, limit: 100 });
        } catch (err) {
          this.logger.warn(`[catalog ${businessId}] reconcile pull failed: ${(err as Error).message}`);
          break;
        }
        metaProducts.push(...(res.data ?? []));
        after = res.paging?.cursors?.after;
        if (!after || !res.paging?.next) break;
      }
    }

    for (const mp of metaProducts) {
      const ourP = ourByKey.get(mp.retailer_id);
      if (!ourP) continue; // new items are handled by importCatalog
      const metaPrice = parseMetaPriceToNumber(mp.price);
      if (metaPrice == null) continue;
      if (Math.abs(metaPrice - Number(ourP.price)) < 0.01) continue;
      await this.prisma.product.update({
        where: { id: ourP.id },
        data: { price: metaPrice, metaSyncedAt: new Date() },
      });
      updated++;
    }

    if (updated) this.logger.log(`[catalog ${businessId}] reconcile updated ${updated} price(s) from Meta`);
    return { updated };
  }

  /**
   * One-time import of a seller's PRE-EXISTING Meta catalog into our DB so they
   * don't rebuild it in our app. Creates a Product for every catalog item we
   * don't already have (matched by retailer_id), capturing metaRetailerId. Called
   * on connect. Best-effort; logs and continues on a bad row.
   */
  async importCatalog(businessId: string): Promise<{ imported: number }> {
    const ctx = await this.getSellerCtx(businessId);
    const catalogId = ctx?.catalogId ?? (await this.ensureCatalog(businessId));
    if (!ctx || !catalogId) return { imported: 0 };

    const existing = await this.prisma.product.findMany({
      where: { businessId },
      select: { id: true, metaRetailerId: true },
    });
    const known = new Set<string>();
    for (const p of existing) {
      known.add(p.id);
      if (p.metaRetailerId) known.add(p.metaRetailerId);
    }

    let imported = 0;
    let after: string | undefined;
    for (let page = 0; page < 20; page++) {
      let res: Awaited<ReturnType<MetaGraphService['getCatalogProducts']>>;
      try {
        res = await this.meta.getCatalogProducts(catalogId, ctx.token, { after, limit: 100 });
      } catch (err) {
        this.logger.warn(`[catalog ${businessId}] import pull failed: ${(err as Error).message}`);
        break;
      }
      for (const mp of res.data ?? []) {
        if (!mp.retailer_id || known.has(mp.retailer_id)) continue;
        const price = parseMetaPriceToNumber(mp.price) ?? 0;
        try {
          await this.prisma.product.create({
            data: {
              businessId,
              name: (mp.name ?? 'Imported product').slice(0, 200),
              description: mp.description ?? null,
              price: new Prisma.Decimal(price),
              stockCount: (mp.availability ?? '').toLowerCase().includes('in stock') ? 1 : 0,
              imageUrl: mp.image_url ?? null,
              metaRetailerId: mp.retailer_id,
              metaSyncedAt: new Date(),
            },
          });
          known.add(mp.retailer_id);
          imported++;
        } catch (err) {
          this.logger.warn(`[catalog ${businessId}] import row ${mp.retailer_id} failed: ${(err as Error).message}`);
        }
      }
      after = res.paging?.cursors?.after;
      if (!after || !res.paging?.next) break;
    }

    if (imported) this.logger.log(`[catalog ${businessId}] imported ${imported} product(s) from Meta`);
    return { imported };
  }

  /**
   * Full on-demand sync (dashboard "Enable native cart" action + connect flow):
   * ensure the catalog exists + cart is enabled → import any pre-existing Meta
   * catalog into our DB (so the seller doesn't rebuild) → push our inventory up →
   * flip catalogEnabled on. Returns counts for the dashboard.
   */
  async syncNow(businessId: string): Promise<{
    connected: boolean;
    catalogId: string | null;
    imported: number;
    pushed: number;
    skipped: number;
  }> {
    const catalogId = await this.ensureCatalog(businessId);
    if (!catalogId) {
      return { connected: false, catalogId: null, imported: 0, pushed: 0, skipped: 0 };
    }
    const { imported } = await this.importCatalog(businessId);
    const { pushed, skipped } = await this.pushProducts(businessId);
    await this.prisma.business.update({
      where: { id: businessId },
      data: { catalogEnabled: true },
    });
    return { connected: true, catalogId, imported, pushed, skipped };
  }

  /** Native-cart status for the dashboard. */
  async getStatus(businessId: string): Promise<{
    catalogEnabled: boolean;
    metaCatalogId: string | null;
    connected: boolean;
    totalProducts: number;
    syncable: number;
    withoutImage: number;
  }> {
    const [biz, total, withoutImage] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { catalogEnabled: true, metaCatalogId: true, whatsappPhoneNumberId: true },
      }),
      this.prisma.product.count({ where: { businessId, isActive: true } }),
      this.prisma.product.count({ where: { businessId, isActive: true, imageUrl: null } }),
    ]);
    return {
      catalogEnabled: biz?.catalogEnabled ?? false,
      metaCatalogId: biz?.metaCatalogId ?? null,
      connected: !!biz?.whatsappPhoneNumberId,
      totalProducts: total,
      syncable: total - withoutImage,
      withoutImage,
    };
  }

  /** Turn native cart on/off (dashboard toggle). Disabling also hides the cart on Meta. */
  async setEnabled(businessId: string, enabled: boolean): Promise<void> {
    if (enabled) {
      await this.syncNow(businessId);
      return;
    }
    const ctx = await this.getSellerCtx(businessId);
    if (ctx?.phoneNumberId) {
      try {
        await this.meta.setCommerceSettings(ctx.phoneNumberId, ctx.token, {
          isCartEnabled: false,
          isCatalogVisible: false,
        });
      } catch (err) {
        this.logger.warn(`[catalog ${businessId}] disable cart failed: ${(err as Error).message}`);
      }
    }
    await this.prisma.business.update({
      where: { id: businessId },
      data: { catalogEnabled: false },
    });
  }

  /** Hourly maintenance for one catalog-enabled seller: reconcile Meta→ours + re-push ours→Meta. */
  async runScheduledSync(businessId: string): Promise<void> {
    await this.reconcile(businessId);
    await this.pushProducts(businessId);
  }

  /** Business ids with the native cart enabled (for the scheduler). */
  async listCatalogEnabledBusinessIds(): Promise<string[]> {
    const rows = await this.prisma.business.findMany({
      where: { catalogEnabled: true },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /**
   * Push a business's inventory to Meta ONLY if it has native cart enabled — used
   * by the near-real-time dirty-drain (a business marks itself dirty on any edit,
   * even if it never turned the cart on).
   */
  async pushIfEnabled(businessId: string): Promise<void> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { catalogEnabled: true },
    });
    if (!biz?.catalogEnabled) return;
    await this.pushProducts(businessId);
  }
}
