import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { RedisService } from '../common/services/redis.service';
import { CATALOG_DIRTY_SET_KEY } from './catalog-dirty';
import { CatalogSyncService } from './catalog-sync.service';

/**
 * Hourly catalog maintenance for every catalog-enabled seller: reconcile
 * Meta→ours (catch edits a seller made inside Meta) + re-push ours→Meta. Meta
 * has no real-time "catalog changed" webhook, so this poll is the safety net —
 * the JIT reconcile at order time still covers the money-critical moment.
 *
 * NOTE (single-instance assumption): uses setInterval, so it runs once per
 * process. The backend runs always-on as a single Lightsail instance today; if it
 * ever scales horizontally, move this to a BullMQ repeatable job so it doesn't
 * duplicate on every replica.
 */
@Injectable()
export class CatalogSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CatalogSchedulerService.name);
  private timer?: NodeJS.Timeout;
  private pushTimer?: NodeJS.Timeout;
  private running = false;
  private draining = false;
  private readonly intervalMs = 60 * 60 * 1000; // hourly reconcile
  private readonly drainMs = 5_000; // near-real-time push drain

  constructor(
    private readonly sync: CatalogSyncService,
    private readonly redis: RedisService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
    // Near-real-time push: drain the dirty-set (businesses edited since the last
    // drain) every few seconds and push their inventory to Meta.
    this.pushTimer = setInterval(() => void this.drainDirty(), this.drainMs);
    this.pushTimer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.running) return; // never overlap runs
    this.running = true;
    try {
      const ids = await this.sync.listCatalogEnabledBusinessIds();
      for (const id of ids) {
        try {
          await this.sync.runScheduledSync(id);
        } catch (err) {
          this.logger.warn(`scheduled sync failed for ${id}: ${(err as Error).message}`);
        }
      }
      if (ids.length) this.logger.log(`hourly catalog sync ran for ${ids.length} seller(s)`);
    } catch (err) {
      this.logger.warn(`catalog scheduler tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Near-real-time push: pop dirty businesses and push each (if cart enabled). */
  private async drainDirty(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      const popped = await this.redis.spop(CATALOG_DIRTY_SET_KEY, 25);
      const ids = Array.isArray(popped) ? popped : popped ? [popped] : [];
      for (const id of ids) {
        try {
          await this.sync.pushIfEnabled(id);
        } catch (err) {
          this.logger.warn(`dirty push failed for ${id}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      this.logger.warn(`catalog dirty drain failed: ${(err as Error).message}`);
    } finally {
      this.draining = false;
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.pushTimer) clearInterval(this.pushTimer);
  }
}
