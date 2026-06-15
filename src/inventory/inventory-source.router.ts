import { Injectable } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { GoogleSheetsInventorySource } from './google-sheets-inventory.source';
import type {
  InventorySource,
  NormalisedQuery,
  ProductHit,
} from './interfaces/inventory-source.interface';
import { ManagedInventorySource } from './managed-inventory.source';

const MODE_CACHE_TTL_SECONDS = 60;

type Mode = 'MANAGED' | 'EXTERNAL_GOOGLE_SHEETS';

/**
 * Per-business `InventorySource` dispatcher. Reads `Business.inventoryMode`
 * (Redis-cached for 60s) and hands off every call to the matching adapter.
 *
 * Wired as the `INVENTORY_SOURCE` provider in InventoryModule — every code path
 * that injects `INVENTORY_SOURCE` automatically gets the right per-business
 * implementation without knowing which one is selected.
 *
 * Note: ManagedInventorySource is still injected directly in the AgentModule
 * graph today (P5). Phase 2 will migrate that to `@Inject(INVENTORY_SOURCE)`
 * so external-sheet sellers also get tool calls routed correctly.
 */
@Injectable()
export class InventorySourceRouter implements InventorySource {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly managed: ManagedInventorySource,
    private readonly sheets: GoogleSheetsInventorySource,
  ) {}

  async search(businessId: string, q: NormalisedQuery): Promise<ProductHit[]> {
    return (await this.pick(businessId)).search(businessId, q);
  }

  async listAll(businessId: string): Promise<ProductHit[]> {
    return (await this.pick(businessId)).listAll(businessId);
  }

  async getCategories(businessId: string): Promise<string[]> {
    return (await this.pick(businessId)).getCategories(businessId);
  }

  async checkStock(businessId: string, productId: string): Promise<number | null> {
    return (await this.pick(businessId)).checkStock(businessId, productId);
  }

  async healthCheck(
    businessId: string,
  ): Promise<{ ok: boolean; reason?: string }> {
    return (await this.pick(businessId)).healthCheck(businessId);
  }

  /** Resolve the active inventory source for this business. Cached in Redis. */
  private async pick(businessId: string): Promise<InventorySource> {
    const mode = await this.getMode(businessId);
    return mode === 'EXTERNAL_GOOGLE_SHEETS' ? this.sheets : this.managed;
  }

  private async getMode(businessId: string): Promise<Mode> {
    const key = `inventory:mode:${businessId}`;
    const cached = await this.redis.get(key);
    if (cached === 'MANAGED' || cached === 'EXTERNAL_GOOGLE_SHEETS') {
      return cached;
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { inventoryMode: true },
    });
    const mode: Mode = business?.inventoryMode === 'EXTERNAL_GOOGLE_SHEETS'
      ? 'EXTERNAL_GOOGLE_SHEETS'
      : 'MANAGED';

    await this.redis.set(key, mode, 'EX', MODE_CACHE_TTL_SECONDS);
    return mode;
  }

  /** Drop the cached mode for a business — call after switching mode in the
   * controller so the next agent call sees the new source immediately. */
  async invalidateModeCache(businessId: string): Promise<void> {
    await this.redis.del(`inventory:mode:${businessId}`);
  }
}
