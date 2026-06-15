import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../common/config/env.config';
import { EmailService } from '../common/services/email.service';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { GoogleOAuthService } from './google-oauth.service';
import type {
  InventorySource,
  NormalisedQuery,
  ProductHit,
} from './interfaces/inventory-source.interface';

// Canonical column → list of acceptable header strings (lowercased, trimmed).
// Order matters only for the auto-detect first-match; persisted maps use the
// canonical key.
const HEADER_ALIASES: Record<CanonicalColumn, string[]> = {
  name: ['name', 'product', 'product name', 'title'],
  price: ['price', 'amount', 'cost'],
  stockCount: ['stockcount', 'stock count', 'stock', 'quantity', 'qty', 'inventory'],
  sku: ['sku', 'code', 'product code'],
  category: ['category', 'type', 'group'],
  imageUrl: ['imageurl', 'image url', 'image', 'picture', 'photo'],
  description: ['description', 'desc', 'details'],
};

type CanonicalColumn =
  | 'name'
  | 'price'
  | 'stockCount'
  | 'sku'
  | 'category'
  | 'imageUrl'
  | 'description';

const REQUIRED_COLUMNS: CanonicalColumn[] = ['name', 'price'];

const SHEET_RANGE = 'A1:Z10000';
const ROWS_CACHE_TTL_SECONDS = 60;
const MODE_CACHE_TTL_SECONDS = 60; // (used by InventorySourceRouter, kept here as a sibling const for reference)
const ACCESS_TOKEN_GRACE_SECONDS = 60;
const OPERATOR_NOTIFY_TTL_SECONDS = 3600;

interface SheetRow {
  /** 1-based row number in the sheet, including the header (header is row 1). */
  rowNumber: number;
  raw: Record<CanonicalColumn, string>;
}

interface CachedRows {
  rows: SheetRow[];
  columnMap: Record<string, string>;
}

interface SheetsValuesResponse {
  values?: string[][];
  error?: { message?: string };
}

/**
 * Implements `InventorySource` backed by a seller's Google Sheet.
 *
 * Design notes:
 *  - Read-only via the Sheets v4 API. No writes — column-drift / out-of-stock
 *    handling lives on the seller's side in their own sheet.
 *  - Access tokens cached in Redis until ~1m before expiry. Refresh token is
 *    stored AES-256-GCM-encrypted on `Business.googleRefreshTokenEnc` (it
 *    doesn't rotate, so we don't need to write it back on refresh).
 *  - Sheet rows themselves are cached in Redis for 60s. Most agent turns
 *    happen within seconds of each other on the same conversation — this
 *    keeps inventory lookups effectively free.
 *  - Column mapping is auto-detected on first connect (lowercased substring
 *    match against canonical aliases). Persisted to `googleSheetColumnMap` so
 *    later renames-by-position are explicit (seller fixes via reconnect).
 *  - Health-check failures escalate to PLATFORM_OPERATOR_EMAIL — but
 *    deduplicated via Redis `SET NX` with a 1h TTL per business so a sustained
 *    outage emails the operator once, not every customer message.
 */
@Injectable()
export class GoogleSheetsInventorySource implements InventorySource {
  private readonly logger = new Logger(GoogleSheetsInventorySource.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly encryption: EncryptionService,
    private readonly oauth: GoogleOAuthService,
    private readonly email: EmailService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  async search(businessId: string, q: NormalisedQuery): Promise<ProductHit[]> {
    const term = q.searchTerms.trim().toLowerCase();
    if (!term) return [];

    const cached = await this.loadAndCacheRows(businessId);
    const hits: ProductHit[] = [];

    for (const row of cached.rows) {
      const hit = this.rowToProductHit(businessId, row);
      if (!hit) continue;

      const name = hit.name.toLowerCase();
      const category = (hit.category ?? '').toLowerCase();
      const description = (hit.description ?? '').toLowerCase();

      let score = 0;
      if (name.includes(term)) score = 0.9;
      else if (category.includes(term)) score = 0.6;
      else if (description.includes(term)) score = 0.4;
      // Loose-token fallback: any whole-token overlap counts a little.
      if (score === 0) {
        const tokens = term.split(/\s+/).filter(Boolean);
        const haystack = `${name} ${category} ${description}`;
        const overlap = tokens.filter((t) => haystack.includes(t)).length;
        if (overlap > 0) score = 0.2 + 0.1 * (overlap / tokens.length);
      }
      if (score === 0) continue;

      hits.push({ ...hit, score });
    }

    // In-stock first, then score desc. Cap at 8 to match ManagedInventorySource.
    hits.sort((a, b) => {
      const stockDiff = (b.stockCount > 0 ? 1 : 0) - (a.stockCount > 0 ? 1 : 0);
      if (stockDiff !== 0) return stockDiff;
      return b.score - a.score;
    });
    return hits.slice(0, 8);
  }

  async listAll(businessId: string): Promise<ProductHit[]> {
    const cached = await this.loadAndCacheRows(businessId);
    const hits: ProductHit[] = [];
    for (const row of cached.rows) {
      const hit = this.rowToProductHit(businessId, row);
      if (hit) hits.push({ ...hit, score: 1 });
    }
    // In-stock first, then cheapest first.
    hits.sort((a, b) => {
      const stockDiff = (b.stockCount > 0 ? 1 : 0) - (a.stockCount > 0 ? 1 : 0);
      if (stockDiff !== 0) return stockDiff;
      return a.price - b.price;
    });
    return hits.slice(0, 50);
  }

  async getCategories(businessId: string): Promise<string[]> {
    const cached = await this.loadAndCacheRows(businessId);
    const set = new Set<string>();
    for (const row of cached.rows) {
      const hit = this.rowToProductHit(businessId, row);
      if (hit?.category) set.add(hit.category);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }

  async checkStock(businessId: string, productId: string): Promise<number | null> {
    const cached = await this.loadAndCacheRows(businessId);
    for (const row of cached.rows) {
      const hit = this.rowToProductHit(businessId, row);
      if (hit?.id === productId) return hit.stockCount;
    }
    return null;
  }

  /**
   * Verify the sheet is reachable + parseable. On success, bumps
   * `googleSheetLastOkAt`. On failure, escalates to the platform operator
   * (deduped to one email per business per hour).
   */
  async healthCheck(
    businessId: string,
  ): Promise<{ ok: boolean; reason?: string }> {
    try {
      const cached = await this.loadAndCacheRows(businessId, { force: true });
      await this.prisma.business.update({
        where: { id: businessId },
        data: { googleSheetLastOkAt: new Date() },
      });
      this.logger.debug(
        `Google Sheets healthCheck ok for business=${businessId} rows=${cached.rows.length}`,
      );
      return { ok: true };
    } catch (err) {
      const reason =
        err instanceof ServiceUnavailableException
          ? err.message
          : (err as Error).message;
      this.logger.warn(
        `Google Sheets healthCheck FAILED for business=${businessId}: ${reason}`,
      );
      await this.maybeEscalate(businessId, reason);
      return { ok: false, reason };
    }
  }

  // --------------------------------------------------------------------------
  // Rows fetch + cache
  // --------------------------------------------------------------------------

  private async loadAndCacheRows(
    businessId: string,
    opts: { force?: boolean } = {},
  ): Promise<CachedRows> {
    const cacheKey = `inventory:gsheets:${businessId}`;
    if (!opts.force) {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached) as CachedRows;
        } catch {
          this.logger.warn(`Corrupt rows cache for ${businessId}, refetching`);
        }
      }
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        googleRefreshTokenEnc: true,
        googleSheetId: true,
        googleSheetColumnMap: true,
      },
    });

    if (!business) {
      throw new ServiceUnavailableException('Business not found');
    }
    if (!business.googleRefreshTokenEnc) {
      throw new ServiceUnavailableException(
        'Google Sheets is not connected for this business.',
      );
    }
    if (!business.googleSheetId) {
      throw new ServiceUnavailableException(
        'No Google Sheet is selected for this business.',
      );
    }

    const accessToken = await this.getAccessToken(
      businessId,
      business.googleRefreshTokenEnc,
    );

    const sheetUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      business.googleSheetId,
    )}/values/${encodeURIComponent(SHEET_RANGE)}?majorDimension=ROWS`;

    this.logger.debug(
      `Fetching Google Sheet ${business.googleSheetId} for business=${businessId}`,
    );

    const res = await fetch(sheetUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = (await res.json().catch(() => ({}))) as SheetsValuesResponse;
    if (!res.ok) {
      throw new ServiceUnavailableException(
        `Google Sheets read failed: ${data.error?.message ?? res.status}`,
      );
    }

    const values = data.values ?? [];
    if (values.length === 0) {
      throw new ServiceUnavailableException(
        'Sheet appears empty — add a header row plus at least one product row.',
      );
    }

    const headerRow = values[0].map((h) => (h ?? '').toString());
    const persisted = business.googleSheetColumnMap as
      | Record<string, string>
      | null;
    const columnMap =
      persisted ?? (await this.persistAutoDetectedMap(businessId, headerRow));

    const cols = this.resolveColumnIndices(headerRow, columnMap);
    this.assertRequiredColumns(cols);

    const rows: SheetRow[] = values.slice(1).map((cells, idx) => ({
      rowNumber: idx + 2,
      raw: {
        name: cellAt(cells, cols.name),
        price: cellAt(cells, cols.price),
        stockCount: cellAt(cells, cols.stockCount),
        sku: cellAt(cells, cols.sku),
        category: cellAt(cells, cols.category),
        imageUrl: cellAt(cells, cols.imageUrl),
        description: cellAt(cells, cols.description),
      },
    }));

    const payload: CachedRows = { rows, columnMap };
    await this.redis.set(
      cacheKey,
      JSON.stringify(payload),
      'EX',
      ROWS_CACHE_TTL_SECONDS,
    );
    return payload;
  }

  /**
   * Map a single sheet row → ProductHit (or null if the row is unsellable —
   * blank name, malformed price, etc.). `id` is sheet-stable: `{sheetId}#{row}`.
   */
  private rowToProductHit(
    _businessId: string,
    row: SheetRow,
  ): ProductHit | null {
    const name = row.raw.name.trim();
    if (!name) return null;

    const priceStr = row.raw.price.trim().replace(/,/g, '');
    const price = Number(priceStr);
    if (!Number.isFinite(price) || price < 0) return null;

    const stockStr = row.raw.stockCount.trim();
    let stockCount = 0;
    if (stockStr !== '') {
      const parsed = parseInt(stockStr, 10);
      stockCount = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }

    const category = row.raw.category.trim() || null;
    const description = row.raw.description.trim() || null;
    const imageUrl = row.raw.imageUrl.trim() || null;

    // `id` carries the sheet rowNumber so checkStock can find it back without
    // an extra lookup table. We don't expose the businessId in it on purpose —
    // tenant-scope is already enforced by the caller's businessId arg.
    const id = `gs:${row.rowNumber}`;

    return {
      id,
      name,
      description,
      category,
      price,
      stockCount,
      imageUrl,
      score: 0,
    };
  }

  // --------------------------------------------------------------------------
  // Column map auto-detection
  // --------------------------------------------------------------------------

  /**
   * Resolve canonical column → sheet column-letter ("A".."Z") map from the
   * sheet header row. Returns the auto-detected map; the caller decides
   * whether to persist.
   */
  private autoDetectColumnMap(headerRow: string[]): Record<string, string> {
    const map: Record<string, string> = {};
    const seenLetters = new Set<string>();

    for (const canonical of Object.keys(HEADER_ALIASES) as CanonicalColumn[]) {
      const aliases = HEADER_ALIASES[canonical];
      for (let i = 0; i < headerRow.length; i++) {
        const header = (headerRow[i] ?? '').toString().trim().toLowerCase();
        if (!header) continue;
        if (!aliases.includes(header)) continue;
        const letter = columnIndexToLetter(i);
        if (seenLetters.has(letter)) continue;
        map[canonical] = letter;
        seenLetters.add(letter);
        break;
      }
    }
    return map;
  }

  private async persistAutoDetectedMap(
    businessId: string,
    headerRow: string[],
  ): Promise<Record<string, string>> {
    const map = this.autoDetectColumnMap(headerRow);
    await this.prisma.business.update({
      where: { id: businessId },
      data: { googleSheetColumnMap: map },
    });
    this.logger.log(
      `Auto-detected Google Sheet column map for business=${businessId}: ${JSON.stringify(
        map,
      )}`,
    );
    return map;
  }

  private resolveColumnIndices(
    headerRow: string[],
    map: Record<string, string>,
  ): Record<CanonicalColumn, number> {
    const out: Record<CanonicalColumn, number> = {
      name: -1,
      price: -1,
      stockCount: -1,
      sku: -1,
      category: -1,
      imageUrl: -1,
      description: -1,
    };
    for (const key of Object.keys(out) as CanonicalColumn[]) {
      const letter = map[key];
      if (typeof letter !== 'string' || letter.length === 0) continue;
      const idx = columnLetterToIndex(letter);
      if (idx < 0) continue;
      out[key] = idx;
    }
    // Warn (don't fail) if optional columns are missing.
    for (const key of ['category', 'description', 'imageUrl', 'sku'] as const) {
      if (out[key] < 0) {
        this.logger.debug(
          `Sheet header missing optional column '${key}' (headers=${JSON.stringify(
            headerRow,
          )})`,
        );
      }
    }
    return out;
  }

  private assertRequiredColumns(cols: Record<CanonicalColumn, number>): void {
    const missing = REQUIRED_COLUMNS.filter((c) => cols[c] < 0);
    if (missing.length > 0) {
      throw new ServiceUnavailableException(
        `Google Sheet is missing required column(s): ${missing.join(
          ', ',
        )}. Add a header row with at minimum 'name' and 'price'.`,
      );
    }
  }

  // --------------------------------------------------------------------------
  // Access-token caching + refresh
  // --------------------------------------------------------------------------

  private async getAccessToken(
    businessId: string,
    refreshTokenEnc: string,
  ): Promise<string> {
    const key = `auth:gsheets:accessToken:${businessId}`;
    const cached = await this.redis.get(key);
    if (cached) return cached;

    let refreshToken: string;
    try {
      refreshToken = this.encryption.decrypt(refreshTokenEnc);
    } catch (err) {
      this.logger.error(
        `Failed to decrypt Google refresh token for business=${businessId}: ${
          (err as Error).message
        }`,
      );
      throw new ServiceUnavailableException(
        'Stored Google credentials are unreadable — please reconnect Google Sheets.',
      );
    }

    const { accessToken, expiresAt } =
      await this.oauth.refreshAccessToken(refreshToken);

    const ttlSeconds = Math.max(
      30,
      Math.floor((expiresAt.getTime() - Date.now()) / 1000) -
        ACCESS_TOKEN_GRACE_SECONDS,
    );
    await this.redis.set(key, accessToken, 'EX', ttlSeconds);
    return accessToken;
  }

  // --------------------------------------------------------------------------
  // Operator escalation (deduped per business)
  // --------------------------------------------------------------------------

  private async maybeEscalate(businessId: string, reason: string): Promise<void> {
    const operator = this.config.get('PLATFORM_OPERATOR_EMAIL', { infer: true });
    if (!operator) return; // operator email not configured — nothing to do

    const dedupeKey = `notify:gsheets-fail:${businessId}`;
    // SET NX returns "OK" on insert, null when the key already exists.
    const acquired = await this.redis.set(
      dedupeKey,
      '1',
      'EX',
      OPERATOR_NOTIFY_TTL_SECONDS,
      'NX',
    );
    if (acquired !== 'OK') return;

    try {
      const business = await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { businessName: true, ownerEmail: true, googleSheetId: true },
      });
      const subject = `[AgentEmployee] Google Sheets inventory failing for ${
        business?.businessName ?? businessId
      }`;
      const text = [
        `Heads up — the Google Sheets inventory adapter just failed health check.`,
        ``,
        `Business: ${business?.businessName ?? '(unknown)'} (${businessId})`,
        `Owner:    ${business?.ownerEmail ?? '(unknown)'}`,
        `Sheet ID: ${business?.googleSheetId ?? '(unknown)'}`,
        ``,
        `Reason: ${reason}`,
        ``,
        `The agent will keep answering questions but won't sell until the sheet is reachable again.`,
        `Further failures within the next hour will not generate more emails.`,
      ].join('\n');

      await this.email.sendMail({
        to: operator,
        subject,
        text,
      });
      this.logger.log(
        `Escalated Google Sheets failure for ${businessId} to ${operator}`,
      );
    } catch (err) {
      this.logger.warn(
        `Failed to escalate Google Sheets failure for ${businessId}: ${
          (err as Error).message
        }`,
      );
    }
  }
}

// ----------------------------------------------------------------------------
// helpers (file-local)
// ----------------------------------------------------------------------------

function cellAt(row: string[], index: number): string {
  if (index < 0) return '';
  const v = row[index];
  return v === undefined || v === null ? '' : v.toString();
}

function columnLetterToIndex(letter: string): number {
  const cleaned = letter.trim().toUpperCase();
  if (!/^[A-Z]+$/.test(cleaned)) return -1;
  let idx = 0;
  for (let i = 0; i < cleaned.length; i++) {
    idx = idx * 26 + (cleaned.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function columnIndexToLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

// Touch the unused constant to silence noUnusedLocals if MODE_CACHE_TTL_SECONDS
// is read by the router file only — keeping it here as documentation lets the
// router import from a single P8 file rather than two.
export const _MODE_CACHE_TTL_SECONDS = MODE_CACHE_TTL_SECONDS;
