import { Injectable } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import type {
  InventorySource,
  NormalisedQuery,
  ProductHit,
} from './interfaces/inventory-source.interface';

@Injectable()
export class ManagedInventorySource implements InventorySource {
  constructor(private readonly prisma: PrismaService) {}

  async search(businessId: string, q: NormalisedQuery): Promise<ProductHit[]> {
    const term = q.searchTerms.trim();
    if (!term) return [];

    // Lower threshold for short search terms — default 0.3 misses valid products
    // with longer names (e.g. "nike" vs "Nike Air Force 1 White" = 0.21)
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        name: string;
        description: string | null;
        category: string | null;
        price: string;
        stockCount: number;
        imageUrl: string | null;
        score: number;
      }[]
    >`
      SELECT id, name, description, category, price::text, "stockCount", "imageUrl",
        GREATEST(
          similarity(name, ${term}),
          similarity(COALESCE(category, ''), ${term}),
          similarity(COALESCE(description, ''), ${term})
        ) AS score
      FROM "Product"
      WHERE "businessId" = ${businessId}
        AND "isActive" = true
        AND (
          name ILIKE '%' || ${term} || '%'
          OR category ILIKE '%' || ${term} || '%'
          OR description ILIKE '%' || ${term} || '%'
          OR name % ${term}
          OR category % ${term}
          OR description % ${term}
        )
      ORDER BY ("stockCount" > 0) DESC, score DESC
      LIMIT 8
    `;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      category: r.category,
      price: parseFloat(r.price),
      stockCount: r.stockCount,
      imageUrl: r.imageUrl,
      score: r.score,
    }));
  }

  async listAll(businessId: string): Promise<ProductHit[]> {
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        name: string;
        description: string | null;
        category: string | null;
        price: string;
        stockCount: number;
        imageUrl: string | null;
      }[]
    >`
      SELECT id, name, description, category, price::text, "stockCount", "imageUrl"
      FROM "Product"
      WHERE "businessId" = ${businessId}
        AND "isActive" = true
      ORDER BY ("stockCount" > 0) DESC, price ASC
      LIMIT 50
    `;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      category: r.category,
      price: parseFloat(r.price),
      stockCount: r.stockCount,
      imageUrl: r.imageUrl,
      score: 1,
    }));
  }

  async getCategories(businessId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ category: string }[]>`
      SELECT DISTINCT category
      FROM "Product"
      WHERE "businessId" = ${businessId}
        AND "isActive" = true
        AND category IS NOT NULL
      ORDER BY category
    `;
    return rows.map((r) => r.category);
  }

  async checkStock(businessId: string, productId: string): Promise<number | null> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, businessId, isActive: true },
      select: { stockCount: true },
    });
    return product?.stockCount ?? null;
  }

  async healthCheck(_businessId: string): Promise<{ ok: boolean; reason?: string }> {
    return { ok: true };
  }
}
