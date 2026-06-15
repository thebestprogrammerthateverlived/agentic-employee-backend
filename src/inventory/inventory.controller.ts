import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../common/services/prisma.service';
import { InventoryService } from './inventory.service';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { SearchProductsDto } from './dto/search-products.dto';
import { ImportCsvDto } from './dto/import-csv.dto';
import { SetInventoryModeDto } from './dto/set-mode.dto';
import { BulkDeleteDto } from './dto/bulk-delete.dto';
import { BulkUpdateDto } from './dto/bulk-update.dto';
import { InventorySourceRouter } from './inventory-source.router';
import { ManagedInventorySource } from './managed-inventory.source';

// Hard server-side cap on rows per import call. Matches `@ArrayMaxSize(500)`
// on `ImportCsvDto.rows` so the frontend gets a clean 400 if it slips past
// client-side checks, and prevents a single request from blowing past
// Prisma's `createMany` batch sweet spot.
const MAX_CSV_ROWS = 500;

@Controller('inventory')
@UseGuards(JwtAuthGuard)
export class InventoryController {
  private readonly logger = new Logger(InventoryController.name);

  constructor(
    private readonly inventory: InventoryService,
    private readonly search: ManagedInventorySource,
    private readonly prisma: PrismaService,
    private readonly router: InventorySourceRouter,
  ) {}

  /**
   * Switch the per-business inventory source. EXTERNAL_GOOGLE_SHEETS requires
   * a connected sheet (refresh token + sheet ID present) — otherwise the
   * agent would fall over on the next customer message. Returns 400 in that
   * case so the dashboard can surface a clear error.
   */
  @Post('mode')
  async setMode(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: SetInventoryModeDto,
  ): Promise<{ mode: 'MANAGED' | 'EXTERNAL_GOOGLE_SHEETS' }> {
    if (dto.mode === 'EXTERNAL_GOOGLE_SHEETS') {
      const b = await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { googleRefreshTokenEnc: true, googleSheetId: true },
      });
      if (!b?.googleRefreshTokenEnc || !b?.googleSheetId) {
        throw new BadRequestException(
          'Connect a Google Sheet first before switching to EXTERNAL_GOOGLE_SHEETS.',
        );
      }
    }
    await this.prisma.business.update({
      where: { id: businessId },
      data: { inventoryMode: dto.mode },
    });
    await this.router.invalidateModeCache(businessId);
    return { mode: dto.mode };
  }

  @Post()
  create(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: CreateProductDto,
  ) {
    return this.inventory.create(businessId, dto);
  }

  @Get()
  findAll(@CurrentUser('businessId') businessId: string) {
    return this.inventory.findAll(businessId);
  }

  @Get('categories')
  getCategories(@CurrentUser('businessId') businessId: string) {
    return this.inventory.getCategories(businessId);
  }

  @Get('search')
  searchProducts(
    @CurrentUser('businessId') businessId: string,
    @Query() dto: SearchProductsDto,
  ) {
    return this.search.search(businessId, { searchTerms: dto.q });
  }

  // CSV export (Task 5A) — must be declared BEFORE @Get(':id') so the path
  // segment "export-csv" isn't captured by the :id param route.
  @Get('export-csv')
  async exportCsv(
    @CurrentUser('businessId') businessId: string,
    @Res() res: FastifyReply,
  ): Promise<void> {
    const products = await this.inventory.listForExport(businessId);

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { businessName: true },
    });
    const slug = (business?.businessName ?? 'inventory')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'inventory';
    const date = new Date().toISOString().slice(0, 10);
    const filename = `inventory-${slug}-${date}.csv`;

    const header = 'name,description,category,sku,price,stockCount,imageUrl';
    const lines = [header];
    for (const p of products) {
      lines.push(
        [
          csvEscape(p.name),
          csvEscape(p.description ?? ''),
          csvEscape(p.category ?? ''),
          csvEscape(p.sku ?? ''),
          csvEscape(String(p.price ?? '')),
          csvEscape(String(p.stockCount ?? 0)),
          csvEscape(p.imageUrl ?? ''),
        ].join(','),
      );
    }
    const csv = lines.join('\r\n');

    res
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .header('Cache-Control', 'no-store')
      .send(csv);
  }

  @Get(':id')
  findOne(
    @CurrentUser('businessId') businessId: string,
    @Param('id') id: string,
  ) {
    return this.inventory.findOne(businessId, id);
  }

  @Patch(':id')
  update(
    @CurrentUser('businessId') businessId: string,
    @Param('id') id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.inventory.update(businessId, id, dto);
  }

  @Delete(':id')
  remove(
    @CurrentUser('businessId') businessId: string,
    @Param('id') id: string,
  ) {
    return this.inventory.remove(businessId, id);
  }

  @Post('bulk')
  bulkCreate(
    @CurrentUser('businessId') businessId: string,
    @Body() products: CreateProductDto[],
  ) {
    return this.inventory.bulkCreate(businessId, products);
  }

  // -------------------------------------------------------------------------
  // Bulk delete (Task 5B) — soft-deletes a set of products in one txn.
  //   400  when any productId doesn't belong to the caller's businessId.
  //   409  when any product is referenced by an open order.
  //   200  with { deleted } on success.
  // -------------------------------------------------------------------------
  @Post('bulk-delete')
  @HttpCode(200)
  async bulkDelete(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: BulkDeleteDto,
  ): Promise<{ deleted: string[]; blocked: string[] }> {
    const result = await this.inventory.bulkDelete(businessId, dto.productIds);
    if (result.mismatchedIds.length > 0) {
      throw new BadRequestException({
        message: 'Some productIds do not belong to your business.',
        mismatchedIds: result.mismatchedIds,
      });
    }
    if (result.blockedIds.length > 0) {
      throw new ConflictException({
        message:
          'Some products have open orders and cannot be deleted. Resolve those orders first.',
        blockedIds: result.blockedIds,
      });
    }
    return { deleted: result.deleted, blocked: [] };
  }

  // -------------------------------------------------------------------------
  // Bulk update (Task 5C) — applies one or more ops to the selected products.
  //   400 when any productId doesn't belong to the caller's businessId.
  // -------------------------------------------------------------------------
  @Post('bulk-update')
  @HttpCode(200)
  async bulkUpdate(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: BulkUpdateDto,
  ): Promise<{ updated: number }> {
    const result = await this.inventory.bulkUpdate(
      businessId,
      dto.productIds,
      dto.ops,
    );
    if (result.mismatchedIds.length > 0) {
      throw new BadRequestException({
        message: 'Some productIds do not belong to your business.',
        mismatchedIds: result.mismatchedIds,
      });
    }
    return { updated: result.updated };
  }

  /**
   * Bulk-import products from a parsed CSV. The frontend parses the file
   * client-side and POSTs an array of typed rows here, so this endpoint never
   * touches multipart parsing — it just coalesces defaults, hands off to
   * `bulkCreate` (a single `prisma.product.createMany`), and reports any
   * unrecoverable error in the same `{ created, skipped }` shape the UI uses.
   */
  @Post('import-csv')
  async importCsv(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: ImportCsvDto,
  ): Promise<{ created: number; skipped: { row: number; reason: string }[] }> {
    // Defensive belt-and-braces; class-validator's @ArrayMaxSize already covers this.
    if (dto.rows.length > MAX_CSV_ROWS) {
      return {
        created: 0,
        skipped: [
          {
            row: -1,
            reason: `Import is capped at ${MAX_CSV_ROWS} rows per request.`,
          },
        ],
      };
    }

    const products: CreateProductDto[] = dto.rows.map((row) => ({
      name: row.name,
      description: row.description,
      category: row.category,
      sku: row.sku,
      price: row.price,
      stockCount: row.stockCount ?? 0,
      imageUrl: row.imageUrl,
    }));

    try {
      const result = await this.inventory.bulkCreate(businessId, products);
      return { created: result.created, skipped: [] };
    } catch (err) {
      this.logger.error(
        `CSV import failed for business ${businessId}: ${(err as Error).message}`,
      );
      return {
        created: 0,
        skipped: [
          {
            row: -1,
            reason:
              (err as Error).message ||
              'Database error while importing — no products were saved.',
          },
        ],
      };
    }
  }
}

/**
 * RFC-4180 minimal escape: if the value contains a quote, comma, CR, or LF,
 * wrap it in double quotes and double any internal quotes. Otherwise return
 * the value unchanged. Keeps `inventory-…csv` round-trippable through the
 * matching import parser at `frontend/src/lib/csv-parse.ts`.
 */
function csvEscape(value: string): string {
  if (value === undefined || value === null) return '';
  const needsQuoting = /[",\r\n]/.test(value);
  if (!needsQuoting) return value;
  return `"${value.replace(/"/g, '""')}"`;
}
