import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import type { InventorySource } from '../../inventory/interfaces/inventory-source.interface';
import type { OutboundMessage } from '../../whatsapp/types/webhook-payload.types';

/**
 * Per-turn outbox. Presentation tools push the rich WhatsApp message they build
 * here; AgentGraphService reads it after the graph run and hands it to the
 * orchestrator → inbound worker, which sends it in place of the plain-text
 * reply. Kept transient (one instance per agent turn) — not persisted in state.
 */
export interface PresentationCollector {
  messages: OutboundMessage[];
}

export function createPresentationCollector(): PresentationCollector {
  return { messages: [] };
}

// ---- Meta interactive-message limits (v25.0) -------------------------------
// Reply buttons: ≤3, title ≤20. List: ≤10 rows total, row title ≤24,
// row description ≤72, section title ≤24, action button ≤20. Bodies ≤1024.
const BTN_TITLE_MAX = 20;
const ROW_TITLE_MAX = 24;
const ROW_DESC_MAX = 72;
const LIST_BUTTON_MAX = 20;
const FOOTER_MAX = 60;
const BODY_MAX = 1024;
const ID_MAX = 200;
const MAX_ROWS = 10;

// MVP currency: NGN. Mirrors formatNaira in the notification templates and the
// customer-orders tool so prices read identically everywhere.
function formatNaira(amount: number): string {
  if (!Number.isFinite(amount)) return String(amount);
  return `₦${amount.toLocaleString('en-NG')}`;
}

function truncate(s: string, max: number): string {
  const t = (s ?? '').trim();
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function slugId(prefix: string, label: string): string {
  const slug = (label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${prefix}:${slug || 'x'}`.slice(0, ID_MAX);
}

interface ResolvedProduct {
  id: string;
  name: string;
  price: number;
  description: string | null;
  imageUrl: string | null;
  stockCount: number;
}

/**
 * Resolve caller-supplied product references (ids OR exact names) against the
 * tenant's real catalogue. This is the GROUNDING guarantee: card/menu content
 * (name, price, photo) always comes from the source of truth, never from what
 * the LLM typed. Preserves the caller's order; drops anything unresolved.
 */
async function resolveProducts(
  source: InventorySource,
  businessId: string,
  refs: string[],
): Promise<ResolvedProduct[]> {
  const all = await source.listAll(businessId);
  const byId = new Map(all.map((p) => [p.id, p]));
  const byName = new Map(all.map((p) => [p.name.toLowerCase(), p]));
  const out: ResolvedProduct[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const hit = byId.get(ref) ?? byName.get((ref ?? '').toLowerCase());
    if (hit && !seen.has(hit.id)) {
      seen.add(hit.id);
      out.push({
        id: hit.id,
        name: hit.name,
        price: hit.price,
        description: hit.description,
        imageUrl: hit.imageUrl,
        stockCount: hit.stockCount,
      });
    }
  }
  return out;
}

function isHttpUrl(url: string | null): url is string {
  return !!url && /^https?:\/\//i.test(url);
}

/**
 * Human-readable one-liner for a rich outbound message. Used to (a) record what
 * the agent showed into its own conversation memory, and (b) persist a readable
 * transcript on Message.content so the owner's chat screen shows something
 * meaningful (not a blank) for a card/menu/image reply.
 */
export function describeRichMessage(msg: OutboundMessage): string {
  switch (msg.type) {
    case 'image':
      return `[photo]${msg.caption ? ` ${msg.caption}` : ''}`;
    case 'interactive_buttons': {
      const labels = msg.buttons.map((b) => b.title).join(' · ');
      const photo = msg.headerImageUrl ? '[photo] ' : '';
      return `${photo}${msg.body}\n[buttons: ${labels}]`;
    }
    case 'interactive_list': {
      const rows = msg.sections
        .flatMap((s) => s.rows)
        .map((r) => r.title)
        .join(' · ');
      return `${msg.body}\n[menu: ${rows}]`;
    }
    case 'cta_url':
      return `${msg.body}\n[${msg.buttonText}: ${msg.url}]`;
    case 'text':
      return msg.body;
    default:
      return '[message]';
  }
}

// ITEMLESS notes for the agent's OWN prior rich turns. They contain NO product
// names on purpose: the model was imitating any list-shaped text it saw in its
// history (first `[menu: A · B]`, then the earlier note that still listed items),
// typing a fake menu instead of calling the tool. With no items to copy, there's
// nothing to parrot — and stripRichMarkupFromText removes these exact strings if
// the model still echoes one.
const NOTE_MENU = '(a product menu was shown to the customer here)';
const NOTE_OPTIONS = '(tappable options were shown to the customer here)';
const NOTE_CARD = '(a product photo card was shown to the customer here)';
const NOTE_PHOTO = '(a product photo was sent to the customer here)';

/** Itemless memory note for a rich message the agent just sent (for LLM history). */
export function richMemoryNote(msg: OutboundMessage): string {
  switch (msg.type) {
    case 'image':
      return NOTE_PHOTO;
    case 'interactive_buttons':
      return msg.headerImageUrl ? NOTE_CARD : NOTE_OPTIONS;
    case 'interactive_list':
      return NOTE_MENU;
    default:
      return '';
  }
}

/**
 * Rewrite the transcript markup (`[menu: …]`, `[photo]`, `[buttons: …]`) that
 * describeRichMessage stores on Message.content into ITEMLESS past-tense notes,
 * for feeding the agent's OWN prior turns back as memory (covers cold DB loads).
 * The DB keeps the original markup (for the owner's chat view); only the LLM's
 * view is sanitised — and it never sees the product names it might copy.
 */
export function sanitizeAssistantMarkupForLlm(content: string): string {
  if (!content) return content;
  return content
    .replace(/\[photo\]\s*/gi, '')
    .replace(/\[menu:[^\]]*\]/gi, NOTE_MENU)
    .replace(/\[buttons:[^\]]*\]/gi, NOTE_OPTIONS)
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/**
 * Safety net for CUSTOMER-FACING text: if the model still typed transcript
 * markup despite the history sanitiser + prompt rule, strip it so the customer
 * never sees "[menu: …]" / "[photo]" / "[buttons: …]". (The right behaviour is to
 * call the tool; this just makes a slip harmless.)
 */
export function stripRichMarkupFromText(text: string): string {
  if (!text) return text;
  return text
    .replace(/\[photo\]\s*/gi, '')
    .replace(/\[menu:[^\]]*\]/gi, '')
    .replace(/\[buttons:[^\]]*\]/gi, '')
    // Itemless history notes the model may echo verbatim (see richMemoryNote /
    // sanitizeAssistantMarkupForLlm), plus the older item-listing note form.
    .replace(
      /\((?:a product (?:menu|photo card|photo)|tappable options)[^)]*\)/gi,
      '',
    )
    .replace(/\((?:already showed|with tappable buttons)[^)]*\)/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** WhatsApp/DB messageType tag for a rich outbound message (text|image|buttons|list). */
export function richMessageType(msg: OutboundMessage): string {
  switch (msg.type) {
    case 'image':
      return 'image';
    case 'interactive_buttons':
      return 'buttons';
    case 'interactive_list':
      return 'list';
    case 'cta_url':
      return 'cta_url';
    default:
      return 'text';
  }
}

/** The image URL a rich message carries (for Message.attachments), if any. */
export function richMessageImageUrl(msg: OutboundMessage): string | null {
  if (msg.type === 'image') return msg.link;
  if (msg.type === 'interactive_buttons' && msg.headerImageUrl) {
    return msg.headerImageUrl;
  }
  return null;
}

/**
 * show_product_menu — a tappable LIST of several products. Each row shows the
 * product name (title) + price/description (description); tapping a row sends
 * the product name back as the customer's next message. Use when the customer
 * is browsing and you want them to pick from 2–10 items.
 */
/**
 * Build a tappable product-menu (interactive list) message from resolved
 * products. Shared by show_product_menu and the deterministic category-browse
 * path in the orchestrator. Returns null when there are no products.
 */
export function buildProductMenuMessage(
  products: Array<{ id: string; name: string; price: number; description?: string | null }>,
  opts: { intro?: string; footer?: string; buttonText?: string } = {},
): OutboundMessage | null {
  const rows = products.slice(0, MAX_ROWS);
  if (rows.length === 0) return null;
  return {
    type: 'interactive_list',
    body: truncate(opts.intro || 'Here are a few options — tap one to see it:', BODY_MAX),
    buttonText: truncate(opts.buttonText || 'View products', LIST_BUTTON_MAX),
    ...(opts.footer ? { footer: truncate(opts.footer, FOOTER_MAX) } : {}),
    sections: [
      {
        rows: rows.map((p) => ({
          id: slugId('prod', p.id),
          title: truncate(p.name, ROW_TITLE_MAX),
          description: truncate(
            p.description ? `${formatNaira(p.price)} · ${p.description}` : formatNaira(p.price),
            ROW_DESC_MAX,
          ),
        })),
      },
    ],
  };
}

export function createShowProductMenuTool(
  source: InventorySource,
  businessId: string,
  collector: PresentationCollector,
) {
  return tool(
    async ({ intro, product_ids, button_text, footer }) => {
      const products = (
        await resolveProducts(source, businessId, product_ids ?? [])
      ).slice(0, MAX_ROWS);
      const menu = buildProductMenuMessage(products, {
        intro,
        footer,
        buttonText: button_text,
      });
      if (!menu) {
        return 'No matching products in the catalogue — do not show a menu; reply in plain text with the available categories instead.';
      }
      collector.messages.push(menu);
      return `Shown a tappable menu of ${products.length} product(s): ${products
        .map((p) => p.name)
        .join(', ')}. The customer sees it now — keep your text reply empty or a single short line; do not re-list the products in text.`;
    },
    {
      name: 'show_product_menu',
      description:
        'Show the customer a TAPPABLE LIST of products to choose from (up to 10 items). ' +
        'Use when browsing / "show me your X" — the customer taps a product instead of typing. ' +
        'Pass product_ids from a previous check_inventory or list_products result; price and image are pulled from the catalogue automatically. ' +
        'If there are more products than you show (list_products `count` > items shown), set `footer` (or say in `intro`) that there are more so the customer knows this is not the whole stock. Do NOT also list the products in your text reply.',
      schema: z.object({
        intro: z
          .string()
          .describe(
            'One short friendly line shown above the list (e.g. "Here are our best-selling sneakers:").',
          ),
        product_ids: z
          .array(z.string())
          .describe(
            'Product ids (or exact names) to show, from a prior inventory tool result. Up to 10 items.',
          ),
        button_text: z
          .string()
          .optional()
          .describe('Label for the list-open button (≤20 chars). Default "View products".'),
        footer: z
          .string()
          .optional()
          .describe(
            'Optional small note under the list (≤60 chars) — use it when there are more items than shown, e.g. "Showing 10 of 18 — ask for a brand or budget".',
          ),
      }),
    },
  );
}

/**
 * show_category_menu — the WELCOME menu. Shows a NEW / greeting / just-browsing
 * customer a tappable list of the store's product CATEGORIES (Footwear, Bags…)
 * under a one-line intro about the store. Categories come from the real
 * catalogue (grounded) — the agent only writes the intro. When the customer
 * taps a category, the agent lists that category with list_products(category).
 */
/**
 * Build a tappable category-menu message from a list of category names. Shared
 * by the show_category_menu tool and the deterministic /menu slash command.
 * Returns null when there are no usable categories (caller falls back to text).
 */
export function buildCategoryMenuMessage(
  categories: string[],
  intro: string,
): OutboundMessage | null {
  const cats = categories
    .filter((c) => !!c && c.trim().length > 0)
    .slice(0, MAX_ROWS);
  if (cats.length === 0) return null;
  const body = truncate(intro || 'What are you shopping for today?', BODY_MAX);
  if (cats.length <= 3) {
    return {
      type: 'interactive_buttons',
      body,
      buttons: cats.map((c) => ({
        id: slugId('cat', c),
        title: truncate(c, BTN_TITLE_MAX),
      })),
    };
  }
  return {
    type: 'interactive_list',
    body,
    buttonText: 'Browse',
    sections: [
      {
        rows: cats.map((c) => ({
          id: slugId('cat', c),
          title: truncate(c, ROW_TITLE_MAX),
        })),
      },
    ],
  };
}

export function createShowCategoryMenuTool(
  source: InventorySource,
  businessId: string,
  collector: PresentationCollector,
) {
  return tool(
    async ({ intro }) => {
      const categories = await source.getCategories(businessId);
      const msg = buildCategoryMenuMessage(
        categories,
        intro || 'What are you shopping for today?',
      );
      if (!msg) {
        return 'This store has no categories set up — do not show a category menu; use list_products or reply in plain text.';
      }
      collector.messages.push(msg);
      return `Shown a category menu: ${categories
        .filter((c) => !!c && c.trim())
        .slice(0, MAX_ROWS)
        .join(', ')}. When the customer taps one, call list_products(category) then show_product_menu for that category. Keep your text reply empty.`;
    },
    {
      name: 'show_category_menu',
      description:
        'Show a NEW or greeting customer (someone who says hi / asks what you sell / is just browsing without naming a product) a tappable menu of the store’s product CATEGORIES, under a short warm intro about the store. ' +
        'The categories are pulled from the catalogue automatically — you only write the intro. Use this as your FIRST reply to a greeting instead of asking "what are you looking for?" in plain text.',
      schema: z.object({
        intro: z
          .string()
          .describe(
            'One or two short lines introducing the store and inviting them to pick a category (e.g. "Welcome to DrippyHub 🔥 Sneakers, bags, joggers, watches & more — what are you after?").',
          ),
      }),
    },
  );
}

/**
 * show_product_card — a single product CARD: the product PHOTO on top, then
 * name + price (+ optional note) and up to two tappable buttons ("Buy now",
 * "See other items"). Use when the customer is focused on ONE product. Falls
 * back to a text-header card when the product has no image.
 */
export function createShowProductCardTool(
  source: InventorySource,
  businessId: string,
  collector: PresentationCollector,
) {
  return tool(
    async ({ product_id, note }) => {
      const [product] = await resolveProducts(source, businessId, [product_id]);
      if (!product) {
        return 'That product is not in the catalogue — do not show a card; use check_inventory to find the right product first.';
      }
      const bodyLines = [`${product.name} — ${formatNaira(product.price)}`];
      if (note) bodyLines.push(note);
      else if (product.description) bodyLines.push(product.description);

      collector.messages.push({
        type: 'interactive_buttons',
        body: truncate(bodyLines.join('\n'), BODY_MAX),
        ...(isHttpUrl(product.imageUrl)
          ? { headerImageUrl: product.imageUrl }
          : { header: truncate(product.name, 60) }),
        buttons: [
          { id: slugId('buy', product.id), title: truncate('Buy now', BTN_TITLE_MAX) },
          { id: 'browse-more', title: truncate('See other items', BTN_TITLE_MAX) },
        ],
      });
      return `Shown a product card for "${product.name}" (${formatNaira(
        product.price,
      )})${isHttpUrl(product.imageUrl) ? ' with its photo' : ' (no photo on file)'} and Buy/Browse buttons. The customer sees it now — keep your text reply empty or a single short line.`;
    },
    {
      name: 'show_product_card',
      description:
        'Show ONE product as a rich card: its photo, name, price, and tappable "Buy now" / "See other items" buttons. ' +
        'Use when the conversation is focused on a single product (the customer asked about it, or you are recommending it). ' +
        'Pass product_id from an inventory tool result; the photo and price come from the catalogue. Do NOT repeat the name/price in your text reply.',
      schema: z.object({
        product_id: z
          .string()
          .describe('The product id (or exact name) from a prior inventory tool result.'),
        note: z
          .string()
          .optional()
          .describe(
            'Optional one-line note under the price (e.g. "Only 2 left!" or a colour/size detail). Keep it short.',
          ),
      }),
    },
  );
}

/**
 * show_choices — generic guided clicking for NON-product decisions: pick a
 * category, "Pay now / Keep shopping", size/colour options, yes/no, etc.
 * ≤3 choices → reply buttons; 4–10 → a list. Tapping sends the choice label
 * back as the customer's next message.
 */
export function createShowChoicesTool(collector: PresentationCollector) {
  return tool(
    async ({ question, choices }) => {
      const opts = (choices ?? [])
        .map((c) => (c ?? '').trim())
        .filter((c) => c.length > 0)
        .slice(0, MAX_ROWS);
      if (opts.length < 2) {
        return 'Need at least 2 non-empty choices to show buttons — reply in plain text instead.';
      }
      if (opts.length <= 3) {
        collector.messages.push({
          type: 'interactive_buttons',
          body: truncate(question || 'Please choose:', BODY_MAX),
          buttons: opts.map((label) => ({
            id: slugId('choice', label),
            title: truncate(label, BTN_TITLE_MAX),
          })),
        });
      } else {
        collector.messages.push({
          type: 'interactive_list',
          body: truncate(question || 'Please choose:', BODY_MAX),
          buttonText: 'Choose',
          sections: [
            {
              rows: opts.map((label) => ({
                id: slugId('choice', label),
                title: truncate(label, ROW_TITLE_MAX),
              })),
            },
          ],
        });
      }
      return `Shown ${opts.length} tappable choices: ${opts.join(
        ', ',
      )}. The customer sees them now — keep your text reply empty or a single short line.`;
    },
    {
      name: 'show_choices',
      description:
        'Show the customer 2–10 tappable choices for a NON-product decision — pick a category, "Pay now / Keep shopping", a size/colour, yes/no, etc. ' +
        'Do NOT use this for listing products (use show_product_menu). Do NOT repeat the options in your text reply.',
      schema: z.object({
        question: z
          .string()
          .describe('The short question shown above the choices (e.g. "What would you like to do?").'),
        choices: z
          .array(z.string())
          .describe('2–10 short choice labels the customer can tap (≤20 chars each works best).'),
      }),
    },
  );
}
