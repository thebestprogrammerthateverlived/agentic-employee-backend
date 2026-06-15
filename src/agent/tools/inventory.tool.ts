import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import type { InventorySource } from '../../inventory/interfaces/inventory-source.interface';

export function createInventorySearchTool(source: InventorySource, businessId: string) {
  return tool(
    async ({ query }) => {
      const results = await source.search(businessId, { searchTerms: query });
      if (results.length === 0) {
        const categories = await source.getCategories(businessId);
        return JSON.stringify({
          found: false,
          message: 'No products found matching your search.',
          availableCategories: categories,
        });
      }
      return JSON.stringify({
        found: true,
        products: results.map((p) => ({
          id: p.id,
          name: p.name,
          price: p.price,
          stockCount: p.stockCount,
          category: p.category,
          description: p.description,
        })),
      });
    },
    {
      name: 'check_inventory',
      description:
        'Search the store inventory for products. Use normalized search terms. Returns product details including price and stock.',
      schema: z.object({
        query: z.string().describe('Normalized product search terms (e.g., "Nike Air Force white size 45")'),
      }),
    },
  );
}

export function createListProductsTool(source: InventorySource, businessId: string) {
  return tool(
    async () => {
      const products = await source.listAll(businessId);
      if (products.length === 0) {
        return JSON.stringify({ found: false, message: 'The catalogue is empty right now.' });
      }
      return JSON.stringify({
        found: true,
        count: products.length,
        products: products.map((p) => ({
          id: p.id,
          name: p.name,
          price: p.price,
          stockCount: p.stockCount,
          category: p.category,
        })),
      });
    },
    {
      name: 'list_products',
      description:
        'List the store catalogue (in-stock first, then cheapest first). Use for broad questions like "what do you have", "what is the cheapest", "show me your shoes", or to compare prices — cases where check_inventory has no specific term to search. Takes no arguments.',
      schema: z.object({}),
    },
  );
}

export function createCheckStockTool(source: InventorySource, businessId: string) {
  return tool(
    async ({ productId }) => {
      const stock = await source.checkStock(businessId, productId);
      if (stock === null) {
        return JSON.stringify({ found: false, message: 'Product not found' });
      }
      return JSON.stringify({ found: true, stockCount: stock, inStock: stock > 0 });
    },
    {
      name: 'check_stock',
      description: 'Check the current stock count for a specific product by ID.',
      schema: z.object({
        productId: z.string().describe('The product ID to check stock for'),
      }),
    },
  );
}
