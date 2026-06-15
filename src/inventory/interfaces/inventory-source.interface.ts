export interface NormalisedQuery {
  searchTerms: string;
  attributes?: Record<string, string>;
}

export interface ProductHit {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  price: number;
  stockCount: number;
  imageUrl: string | null;
  score: number;
}

export interface InventorySource {
  search(businessId: string, q: NormalisedQuery): Promise<ProductHit[]>;
  /** Full catalogue (in-stock first, cheapest first), capped. Backs broad
   * questions like "what do you have" / "what's the cheapest" that `search`
   * can't answer (it returns nothing for generic/superlative terms). */
  listAll(businessId: string): Promise<ProductHit[]>;
  getCategories(businessId: string): Promise<string[]>;
  checkStock(businessId: string, productId: string): Promise<number | null>;
  healthCheck(businessId: string): Promise<{ ok: boolean; reason?: string }>;
}

export const INVENTORY_SOURCE = Symbol('INVENTORY_SOURCE');
