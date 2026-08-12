import { z } from 'zod';

/**
 * THE RULEBOOK.
 *
 * The fixed, closed list of things any merchant's backend can be asked to do,
 * and the exact shape of the question and the answer. Everything else in the
 * merchant-integration story is built on this file: the WordPress plugin, the
 * Shopify app, the connector package a developer drops into a hand-coded site,
 * and the mapping we do on a seller's behalf all resolve to these names.
 *
 * Why a closed list rather than "let each merchant declare whatever":
 *  - The agent's prompts and reasoning stay identical across every integration.
 *    A shop on WooCommerce and a shop on a bespoke Laravel backend both answer
 *    `products.search`, so nothing about the AI changes per customer.
 *  - It bounds the blast radius. The agent can only ever ask for something on
 *    this list — a merchant cannot hand us an endpoint that does something we
 *    never designed for, and we can reason about the worst case once, here.
 *  - Adding a capability is a deliberate act with a schema and a review, not a
 *    config change in someone's dashboard.
 *
 * ⚠️ **Server-to-server only.** None of these run in the visitor's browser. We
 * call the merchant's backend from ours. See
 * `docs/web-widget-and-actions-design.md` §5.0 — browser automation and DOM
 * manipulation are rejected architecture, not unbuilt features.
 *
 * Adding one: give it a name in `noun.verb` form, an input schema the LLM can
 * fill from a conversation, an output shape, and — carefully — `mutates` and
 * `requiresCustomer`. Those two flags are what the safety rails read.
 */

/** How the invoker treats a capability. */
export interface CapabilitySpec {
  /** Stable id. `noun.verb`. Stored on the mapping row; never rename in place. */
  name: string;
  /**
   * Shown to the model as the tool description. Written for an LLM deciding
   * whether to call it, not for a developer reading docs.
   */
  description: string;
  /** What the agent must supply. Doubles as the tool's schema. */
  input: z.ZodObject<z.ZodRawShape>;
  /**
   * Field names we normalise the merchant's response INTO. The mapping row says
   * where each one lives in their payload; this says what we expect to end up
   * with. Anything not listed is dropped — we never hand the model a merchant's
   * raw JSON, because that is how internal ids, cost prices and other people's
   * data leak into a conversation.
   */
  output: readonly string[];
  /** True if the response is a list of `output` records rather than one. */
  returnsList: boolean;
  /**
   * Changes something on the merchant's side. Mutating capabilities must be
   * confirmed with the customer in words before they run, and are refused
   * outright when the integration is in read-only mode.
   */
  mutates: boolean;
  /**
   * Needs a known end user. The agent may only call these once the merchant's
   * own server has signed a session identifying the customer — never on the
   * word of the browser. Without one the agent says "please sign in".
   */
  requiresCustomer: boolean;
}

const PRODUCT_FIELDS = [
  'id',
  'name',
  'price',
  'currency',
  'description',
  'imageUrl',
  'url',
  'inStock',
  'stockCount',
] as const;

const ORDER_FIELDS = [
  'id',
  'status',
  'total',
  'currency',
  'placedAt',
  'itemsSummary',
  'trackingUrl',
] as const;

const CART_FIELDS = ['cartId', 'itemCount', 'subtotal', 'currency', 'checkoutUrl'] as const;

export const CAPABILITIES: readonly CapabilitySpec[] = [
  {
    name: 'products.search',
    description:
      "Search the store's live product catalogue by keywords. Use this whenever the customer " +
      'describes what they want. Returns real products with real prices — never invent either.',
    input: z.object({
      query: z.string().describe('What the customer is looking for, in plain words'),
      limit: z.number().int().min(1).max(50).optional().describe('How many to return (default 10)'),
    }),
    output: PRODUCT_FIELDS,
    returnsList: true,
    mutates: false,
    requiresCustomer: false,
  },
  {
    name: 'products.get',
    description:
      'Fetch one product by its id, for full detail after a search. Returns real stock and price.',
    input: z.object({
      productId: z.string().describe('The product id returned by products.search'),
    }),
    output: PRODUCT_FIELDS,
    returnsList: false,
    mutates: false,
    requiresCustomer: false,
  },
  {
    name: 'orders.list',
    description:
      "List the signed-in customer's recent orders. Only works when the customer is signed in on " +
      'the shop; if they are not, ask them to sign in rather than guessing.',
    input: z.object({
      limit: z.number().int().min(1).max(20).optional().describe('How many (default 5)'),
    }),
    output: ORDER_FIELDS,
    returnsList: true,
    mutates: false,
    requiresCustomer: true,
  },
  {
    name: 'orders.get',
    description: "Fetch one of the signed-in customer's orders by id, including status and tracking.",
    input: z.object({ orderId: z.string().describe('The order id or number') }),
    output: ORDER_FIELDS,
    returnsList: false,
    mutates: false,
    requiresCustomer: true,
  },
  {
    name: 'cart.get',
    description: "Read what is currently in the customer's cart on the shop.",
    input: z.object({}),
    output: CART_FIELDS,
    returnsList: false,
    mutates: false,
    requiresCustomer: true,
  },
  {
    name: 'cart.add',
    description:
      "Add a product to the customer's cart. ALWAYS state the item, quantity and price and get a " +
      'clear yes from the customer before calling this.',
    input: z.object({
      productId: z.string().describe('The product id returned by products.search'),
      quantity: z.number().int().min(1).max(99).describe('How many'),
      variantId: z.string().optional().describe('Size / colour variant id, when the product has one'),
    }),
    output: CART_FIELDS,
    returnsList: false,
    mutates: true,
    requiresCustomer: true,
  },
  {
    name: 'checkout.start',
    description:
      'Get the link that takes the customer to the shop\'s own checkout to pay. We never take the ' +
      'payment ourselves on the web — the shop does.',
    input: z.object({}),
    output: ['checkoutUrl', 'total', 'currency'] as const,
    returnsList: false,
    mutates: true,
    requiresCustomer: true,
  },
  {
    name: 'support.create',
    description:
      'Raise a support ticket with the business on the customer\'s behalf. Summarise their problem ' +
      'accurately; do not promise an outcome or a timeframe.',
    input: z.object({
      subject: z.string().max(200).describe('One-line summary'),
      message: z.string().max(4000).describe("The customer's problem in full"),
    }),
    output: ['ticketId', 'status', 'url'] as const,
    returnsList: false,
    mutates: true,
    requiresCustomer: true,
  },
] as const;

const BY_NAME = new Map(CAPABILITIES.map((c) => [c.name, c]));

export function getCapability(name: string): CapabilitySpec | undefined {
  return BY_NAME.get(name);
}

export const CAPABILITY_NAMES: readonly string[] = CAPABILITIES.map((c) => c.name);

/**
 * Tool name the model sees. Dots aren't allowed in tool names by every provider,
 * so `products.search` is exposed as `products_search`. Kept as a pure function
 * both directions so the mapping stays inspectable.
 */
export function toolNameFor(capability: string): string {
  return capability.replace(/\./g, '_');
}
