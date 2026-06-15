/**
 * Shape the LLM is asked to return when classifying an owner's stock message.
 * Kept narrow on purpose: the agent never decides authorization, never invents
 * products, and never reaches across businesses. Resolution from `ref` →
 * concrete product happens after the parse, against the inventory source.
 */

export type StockIntent =
  | 'ADD' // add a brand-new product (MANAGED only)
  | 'UPDATE' // adjust price / category / description on an existing product
  | 'REMOVE' // soft-delete an existing product
  | 'SET_STOCK' // set stockCount to an absolute value
  | 'ADJUST_STOCK' // increment/decrement stockCount (e.g. "sold 3", "restock 10")
  | 'QUERY' // read-only — works in EXTERNAL mode too
  | 'CONFIRM' // owner replied "yes" / "confirm" / "apply"
  | 'CANCEL' // owner replied "cancel" / "nevermind" / "stop"
  | 'OTHER'; // not a stock command — control router will surface as ambiguous

export interface ParsedOperation {
  intent: Exclude<StockIntent, 'CONFIRM' | 'CANCEL' | 'QUERY' | 'OTHER'>;
  /** Fuzzy human reference — "nike af1 45", "samba", "Red Shirt". */
  ref: string;
  /**
   * For ADD: required (the new product name we'll create).
   * For other ops: optional override the LLM may include when ref alone is
   * ambiguous (rare).
   */
  name?: string;
  /** ADJUST_STOCK delta. Negative for "sold N", positive for "restocked N". */
  delta?: number;
  /** SET_STOCK absolute target. */
  to?: number;
  /** ADD/UPDATE price in major units (Naira/USD), not minor. */
  price?: number;
  /** ADD/UPDATE category. */
  category?: string;
  /** ADD/UPDATE SKU. */
  sku?: string;
  /** ADD initial stock; if omitted defaults to 0 at apply time. */
  initialStock?: number;
}

export interface ParsedStockCommand {
  intent: StockIntent;
  /** Empty unless intent ∈ {ADD, UPDATE, REMOVE, SET_STOCK, ADJUST_STOCK}. */
  operations: ParsedOperation[];
  /** Free-text follow-up the LLM wants surfaced to the owner (e.g. "what color?"). */
  clarification?: string;
  /** Read-only QUERY sub-kind. */
  query?: 'STOCK_OF' | 'LOW' | 'OUT_OF_STOCK' | 'CATEGORIES' | 'OTHER';
  /** For QUERY=STOCK_OF: the product the owner asked about. */
  queryRef?: string;
}

export const STOCK_INTENTS: readonly StockIntent[] = [
  'ADD',
  'UPDATE',
  'REMOVE',
  'SET_STOCK',
  'ADJUST_STOCK',
  'QUERY',
  'CONFIRM',
  'CANCEL',
  'OTHER',
] as const;

export function isMutationIntent(intent: StockIntent): boolean {
  return (
    intent === 'ADD' ||
    intent === 'UPDATE' ||
    intent === 'REMOVE' ||
    intent === 'SET_STOCK' ||
    intent === 'ADJUST_STOCK'
  );
}
