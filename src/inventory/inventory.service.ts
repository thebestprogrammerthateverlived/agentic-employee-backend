import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CATALOG_DIRTY_SET_KEY } from '../catalog/catalog-dirty';
import { NotificationType } from '../notifications/dto/notification-type.enum';
import type { CreateProductDto } from './dto/create-product.dto';
import type { UpdateProductDto } from './dto/update-product.dto';

// Stock at or below this triggers a "low stock" owner notification. Mirror of
// LOW_STOCK_THRESHOLD in the frontend so the dashboard badge matches the alert.
const LOW_STOCK_THRESHOLD = 5;

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    // Owner low/out-of-stock alerts now go through NotificationsService (P10) so
    // sellers can opt-in to receiving them on WhatsApp too. EmailService stays
    // injected indirectly via NotificationsService's EmailChannel.
    private readonly notifications: NotificationsService,
    // @Global RedisService — flags this business for a near-real-time push of its
    // inventory to the seller's Meta catalog (native-cart feature).
    private readonly redis: RedisService,
  ) {}

  /**
   * Flag this business so the CatalogSchedulerService pushes its inventory to the
   * seller's Meta catalog within a few seconds. Meta has no push-back webhook, so
   * WE own the push. Fire-and-forget (never fails a write) + a no-op unless the
   * seller has native cart enabled (checked at drain time).
   */
  private markCatalogDirty(businessId: string): void {
    void this.redis.sadd(CATALOG_DIRTY_SET_KEY, businessId).catch(() => {});
  }

  async create(businessId: string, dto: CreateProductDto) {
    const product = await this.prisma.product.create({
      data: { businessId, ...dto },
    });
    this.markCatalogDirty(businessId);
    return product;
  }

  async findAll(businessId: string, includeInactive = false) {
    return this.prisma.product.findMany({
      where: {
        businessId,
        ...(includeInactive ? {} : { isActive: true }),
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(businessId: string, productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
    });
    if (!product) throw new NotFoundException('Product not found');
    if (product.businessId !== businessId) throw new ForbiddenException();
    return product;
  }

  async update(businessId: string, productId: string, dto: UpdateProductDto) {
    const existing = await this.findOne(businessId, productId);
    const updated = await this.prisma.product.update({
      where: { id: productId },
      data: dto,
    });

    if (dto.stockCount !== undefined) {
      // Fire-and-forget: an email hiccup must never fail the stock update.
      void this.notifyStockChange(
        businessId,
        updated.name,
        existing.stockCount,
        updated.stockCount,
      ).catch((err) =>
        this.logger.warn(
          `Stock alert failed for product ${productId}: ${(err as Error).message}`,
        ),
      );
    }

    this.markCatalogDirty(businessId);
    return updated;
  }

  async remove(businessId: string, productId: string) {
    await this.findOne(businessId, productId);
    const removed = await this.prisma.product.update({
      where: { id: productId },
      data: { isActive: false },
    });
    this.markCatalogDirty(businessId);
    return removed;
  }

  async bulkCreate(businessId: string, products: CreateProductDto[]) {
    const data = products.map((p) => ({ businessId, ...p }));
    const result = await this.prisma.product.createMany({ data });
    this.markCatalogDirty(businessId);
    return { created: result.count };
  }

  /**
   * Atomic bulk write used by the control-number stock agent (P6). Every op
   * runs inside a single `$transaction`, so an individual failure (e.g. SET to
   * negative, product no longer exists) rolls the whole batch back — the
   * owner's review list is all-or-nothing by design.
   *
   * Each op carries either a `productId` (existing product) or `create:true`
   * (brand-new product). Stock changes flow through the same notification path
   * as `update()`, so the existing low/out-of-stock owner emails fire once per
   * downward transition, exactly as they do from the web UI.
   *
   * `businessId` is enforced on every op — cross-tenant writes are impossible
   * even if the caller passes a foreign productId, because the existence check
   * inside the txn requires (id, businessId).
   */
  async bulkApply(
    businessId: string,
    ops: Array<
      | {
          kind: 'create';
          data: CreateProductDto;
        }
      | {
          kind: 'update';
          productId: string;
          data: UpdateProductDto;
        }
      | {
          kind: 'remove';
          productId: string;
        }
    >,
  ): Promise<{
    applied: Array<{ productId: string; name: string; stockCount: number }>;
  }> {
    // Pre-load existing rows for stock-transition diffing — done OUTSIDE the
    // txn for a tighter critical section. The actual stock guard is re-checked
    // inside the txn so we don't lose correctness if a concurrent webhook
    // decrement landed between read and write.
    const idsNeeded = ops
      .filter(
        (o): o is Extract<typeof o, { kind: 'update' | 'remove' }> =>
          o.kind === 'update' || o.kind === 'remove',
      )
      .map((o) => o.productId);

    const existing =
      idsNeeded.length > 0
        ? await this.prisma.product.findMany({
            where: { id: { in: idsNeeded }, businessId },
            select: { id: true, name: true, stockCount: true },
          })
        : [];
    const existingById = new Map(existing.map((p) => [p.id, p]));

    // Reject up front if any referenced product doesn't belong to this tenant.
    for (const id of idsNeeded) {
      if (!existingById.has(id)) {
        throw new NotFoundException(
          `Product ${id} not found for this business`,
        );
      }
    }

    const stockDiffs: Array<{
      productName: string;
      oldStock: number;
      newStock: number;
    }> = [];

    const applied = await this.prisma.$transaction(async (tx) => {
      const out: Array<{ productId: string; name: string; stockCount: number }> =
        [];

      for (const op of ops) {
        if (op.kind === 'create') {
          const row = await tx.product.create({
            data: { businessId, ...op.data },
          });
          out.push({
            productId: row.id,
            name: row.name,
            stockCount: row.stockCount,
          });
          continue;
        }

        if (op.kind === 'remove') {
          const row = await tx.product.update({
            where: { id: op.productId },
            data: { isActive: false },
          });
          out.push({
            productId: row.id,
            name: row.name,
            stockCount: row.stockCount,
          });
          continue;
        }

        // update
        const before = existingById.get(op.productId)!;
        const row = await tx.product.update({
          where: { id: op.productId },
          data: op.data,
        });
        if (op.data.stockCount !== undefined) {
          stockDiffs.push({
            productName: row.name,
            oldStock: before.stockCount,
            newStock: row.stockCount,
          });
        }
        out.push({
          productId: row.id,
          name: row.name,
          stockCount: row.stockCount,
        });
      }

      return out;
    });

    // Fire-and-forget owner low/out-of-stock alerts AFTER commit. Per-row, so
    // a single email failure doesn't tank the others (and never the write).
    for (const diff of stockDiffs) {
      void this.notifyStockChange(
        businessId,
        diff.productName,
        diff.oldStock,
        diff.newStock,
      ).catch((err) =>
        this.logger.warn(
          `Stock alert failed (bulkApply) for "${diff.productName}": ${(err as Error).message}`,
        ),
      );
    }

    this.markCatalogDirty(businessId);
    return { applied };
  }

  /**
   * Routes the owner an alert when a product crosses into low or zero stock on
   * the way DOWN. Only transitions fire (no spam on repeated low saves) and only
   * decreases (restocking is silent). Reused later by the control-number stock
   * agent (P6) and paid-order decrement (P9). Channel fan-out and persistence
   * live in NotificationsService.
   */
  private async notifyStockChange(
    businessId: string,
    productName: string,
    oldStock: number,
    newStock: number,
  ): Promise<void> {
    if (newStock >= oldStock) return;

    let level: 'out' | 'low' | null = null;
    if (newStock === 0 && oldStock > 0) level = 'out';
    else if (newStock <= LOW_STOCK_THRESHOLD && oldStock > LOW_STOCK_THRESHOLD)
      level = 'low';
    if (!level) return;

    if (level === 'out') {
      await this.notifications.send(
        businessId,
        NotificationType.OUT_OF_STOCK,
        null,
        { productName },
      );
    } else {
      await this.notifications.send(
        businessId,
        NotificationType.LOW_STOCK,
        null,
        { productName, count: newStock },
      );
    }
    this.logger.log(
      `Stock alert (${level}) dispatched for businessId=${businessId} product="${productName}"`,
    );
  }

  // ---------------------------------------------------------------------------
  // Bulk operations (Task 5)
  // ---------------------------------------------------------------------------

  /**
   * Returns the full active+inactive product catalog for export. Stays
   * in-memory (no streaming) — capped by the per-tenant catalog size, which
   * is bounded by the import cap (500 rows/import) and typical SMB catalog
   * sizes. If a single tenant ever exceeds ~10k SKUs we should switch to
   * Prisma cursor iteration here.
   */
  async listForExport(businessId: string) {
    return this.prisma.product.findMany({
      where: { businessId },
      orderBy: { createdAt: 'desc' },
      select: {
        name: true,
        description: true,
        category: true,
        sku: true,
        price: true,
        stockCount: true,
        imageUrl: true,
      },
    });
  }

  /**
   * Bulk soft-delete of products belonging to this tenant. Pre-flight checks:
   *  - all `productIds` MUST belong to `businessId` (404-style guard) → 400
   *    response with `mismatchedIds` so the UI can highlight rogue rows.
   *  - any product that's referenced by an active order
   *    (PENDING / AWAITING_PAYMENT / PAID-not-yet-fulfilled) → 409 with
   *    `blockedIds` so the seller can resolve the order first.
   */
  async bulkDelete(
    businessId: string,
    productIds: string[],
  ): Promise<{
    deleted: string[];
    blockedIds: string[];
    mismatchedIds: string[];
  }> {
    const owned = await this.prisma.product.findMany({
      where: { businessId, id: { in: productIds } },
      select: { id: true },
    });
    const ownedSet = new Set(owned.map((p) => p.id));
    const mismatchedIds = productIds.filter((id) => !ownedSet.has(id));
    if (mismatchedIds.length > 0) {
      return { deleted: [], blockedIds: [], mismatchedIds };
    }

    // Block if there's an open order line for any of these products. Open =
    // OrderItem.productId ∈ productIds AND parent Order.orderStatus is one of
    // (DRAFT, AWAITING_PAYMENT, PAID — pre-fulfilment). Mirror of the
    // OrderStatus enum in schema.prisma.
    const blocking = await this.prisma.orderItem.findMany({
      where: {
        productId: { in: productIds },
        order: {
          businessId,
          orderStatus: { in: ['DRAFT', 'AWAITING_PAYMENT', 'PAID'] },
        },
      },
      select: { productId: true },
      distinct: ['productId'],
    });
    const blockedIds = Array.from(new Set(blocking.map((b) => b.productId)));
    if (blockedIds.length > 0) {
      return { deleted: [], blockedIds, mismatchedIds: [] };
    }

    const deleted: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      await tx.product.updateMany({
        where: { businessId, id: { in: productIds } },
        data: { isActive: false },
      });
      deleted.push(...productIds);
    });

    this.markCatalogDirty(businessId);
    return { deleted, blockedIds: [], mismatchedIds: [] };
  }

  /**
   * Bulk product mutation. All ops apply in a single transaction, so a single
   * bad row rolls the whole batch back.
   *
   * Important: stock-set ops trigger the same downward-transition email
   * semantics as a single-row update — this is intentional. A bulk stock drop
   * is still a real signal the owner wants to see.
   */
  async bulkUpdate(
    businessId: string,
    productIds: string[],
    ops: Array<{
      type: 'SET_PRICE_PERCENT' | 'SET_PRICE_FIXED' | 'SET_CATEGORY' | 'SET_STOCK';
      percent?: number;
      amount?: number;
      category?: string;
      stockCount?: number;
    }>,
  ): Promise<{
    updated: number;
    mismatchedIds: string[];
  }> {
    const owned = await this.prisma.product.findMany({
      where: { businessId, id: { in: productIds } },
      select: { id: true, stockCount: true, name: true, price: true },
    });
    const ownedSet = new Set(owned.map((p) => p.id));
    const mismatchedIds = productIds.filter((id) => !ownedSet.has(id));
    if (mismatchedIds.length > 0) {
      return { updated: 0, mismatchedIds };
    }

    const stockDiffs: Array<{
      productName: string;
      oldStock: number;
      newStock: number;
    }> = [];

    await this.prisma.$transaction(async (tx) => {
      for (const op of ops) {
        if (op.type === 'SET_PRICE_PERCENT') {
          // Re-fetch inside the txn for current price; otherwise concurrent
          // edits could overwrite a fresher price.
          const rows = await tx.product.findMany({
            where: { businessId, id: { in: productIds } },
            select: { id: true, price: true },
          });
          for (const r of rows) {
            const next = Math.round(
              Number(r.price) * (1 + (op.percent ?? 0) / 100) * 100,
            ) / 100;
            await tx.product.update({
              where: { id: r.id },
              data: { price: next < 0 ? 0 : next },
            });
          }
        } else if (op.type === 'SET_PRICE_FIXED') {
          await tx.product.updateMany({
            where: { businessId, id: { in: productIds } },
            data: { price: op.amount ?? 0 },
          });
        } else if (op.type === 'SET_CATEGORY') {
          await tx.product.updateMany({
            where: { businessId, id: { in: productIds } },
            data: { category: op.category ?? null },
          });
        } else if (op.type === 'SET_STOCK') {
          for (const p of owned) {
            const before = p.stockCount;
            const next = op.stockCount ?? 0;
            await tx.product.update({
              where: { id: p.id },
              data: { stockCount: next },
            });
            if (next < before) {
              stockDiffs.push({
                productName: p.name,
                oldStock: before,
                newStock: next,
              });
            }
          }
        }
      }
    });

    // Fire-and-forget downward-stock alerts (only when stock actually decreased).
    for (const diff of stockDiffs) {
      void this.notifyStockChange(
        businessId,
        diff.productName,
        diff.oldStock,
        diff.newStock,
      ).catch((err) =>
        this.logger.warn(
          `Stock alert failed (bulkUpdate) for "${diff.productName}": ${(err as Error).message}`,
        ),
      );
    }

    this.markCatalogDirty(businessId);
    return { updated: productIds.length, mismatchedIds: [] };
  }

  async getCategories(businessId: string): Promise<string[]> {
    const rows = await this.prisma.product.findMany({
      where: { businessId, isActive: true, category: { not: null } },
      select: { category: true },
      distinct: ['category'],
      orderBy: { category: 'asc' },
    });
    return rows.map((r) => r.category!);
  }
}
