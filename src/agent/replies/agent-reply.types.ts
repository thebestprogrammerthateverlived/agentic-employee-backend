/**
 * Channel-neutral reply model.
 *
 * The agent's presentation tools used to build Meta/WhatsApp payloads directly,
 * which meant the only surface that could ever render an agent reply was
 * WhatsApp. They now emit an `AgentReply` — a description of *what to show*,
 * with no transport in it — and a renderer per channel turns that into
 * something the channel can actually send:
 *
 *   presentation tools → AgentReply → WhatsappRenderer → Meta payload
 *                                   → WebRenderer      → JSON for the widget
 *
 * Rules for anything added here:
 *  - **No channel limits.** Text is stored full-length. WhatsApp's caps (20-char
 *    button titles, 10 list rows, 1024-char bodies) belong in its renderer, not
 *    here — the web widget has none of them and must not inherit them.
 *  - **No transport fields.** No `messaging_product`, no `recipient_type`.
 *  - **Grounded content only.** Callers resolve products from InventorySource
 *    before building a reply; nothing here should ever hold an LLM-authored
 *    price, name or image.
 */

/** Meta caps interactive ids at 200 chars; harmless everywhere else. */
const ID_MAX = 200;

/**
 * Stable id for a tappable thing. This is what the channel echoes back when the
 * customer taps, so the format is part of the contract with the inbound side —
 * keep it channel-independent and don't change the prefixes casually.
 */
export function slugId(prefix: string, label: string): string {
  const slug = (label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${prefix}:${slug || 'x'}`.slice(0, ID_MAX);
}

/** One selectable thing: a product row, a category, a button. */
export interface AgentReplyItem {
  /** Echoed back by the channel when tapped. Build it with {@link slugId}. */
  id: string;
  /** Primary label, full length. Renderers truncate to their own limits. */
  title: string;
  /** Secondary line — price, description. Channels that can't show it drop it. */
  subtitle?: string;
  /** Item image. WhatsApp list rows can't show one; the web widget can. */
  imageUrl?: string;
}

/** Plain prose. */
export interface AgentReplyText {
  type: 'text';
  body: string;
}

/** A standalone photo. */
export interface AgentReplyImage {
  type: 'image';
  imageUrl: string;
  caption?: string;
}

/** One product in focus: photo, name/price, and a couple of actions. */
export interface AgentReplyCard {
  type: 'card';
  /** Used as the header when there's no image to show instead. */
  title: string;
  /** Name, price, and any note — already composed into display lines. */
  body: string;
  imageUrl?: string;
  buttons: AgentReplyItem[];
}

/**
 * Several things to browse and pick from (products). Always renders as a list
 * on WhatsApp, however few items there are — a product menu reads as a menu.
 */
export interface AgentReplyMenu {
  type: 'menu';
  body: string;
  /** Full set. The WhatsApp renderer caps at 10; the web widget shows all. */
  items: AgentReplyItem[];
  /** Label for the control that opens the list. */
  buttonText?: string;
  footer?: string;
}

/**
 * A small set of options for a decision — categories, "Pay now / Keep
 * shopping", yes/no. Renders as buttons when there are few, a list when there
 * are many; that cutoff is the renderer's business, not the caller's.
 */
export interface AgentReplyChoices {
  type: 'choices';
  body: string;
  items: AgentReplyItem[];
  buttonText?: string;
  footer?: string;
}

/** Body text plus a button that opens a URL (payment link, track order). */
export interface AgentReplyLink {
  type: 'link';
  body: string;
  url: string;
  buttonText: string;
  header?: string;
  footer?: string;
}

/**
 * Swipeable product image carousel (2–10 cards). Each card has an image, body
 * text, and action buttons. Use when showing products for a category and ≥2
 * have images — more engaging than a text list.
 */
export interface AgentReplyCarousel {
  type: 'carousel';
  headerText?: string;
  bodyText?: string;
  cards: Array<{
    imageUrl: string;
    bodyText: string;
    buttons: AgentReplyItem[];
  }>;
}

export type AgentReply =
  | AgentReplyText
  | AgentReplyImage
  | AgentReplyCard
  | AgentReplyMenu
  | AgentReplyChoices
  | AgentReplyLink
  | AgentReplyCarousel;

// ---------------------------------------------------------------------------
// Agent memory notes
// ---------------------------------------------------------------------------

// ITEMLESS notes describing the agent's OWN prior rich turns. They deliberately
// contain NO product names: the model was imitating any list-shaped text in its
// history and typing a fake menu instead of calling the tool. With nothing to
// copy there's nothing to parrot. `stripRichMarkupFromText` removes these exact
// strings from customer-facing text if the model echoes one anyway.
export const NOTE_MENU = '(a product menu was shown to the customer here)';
export const NOTE_OPTIONS = '(tappable options were shown to the customer here)';
const NOTE_CARD = '(a product photo card was shown to the customer here)';
const NOTE_PHOTO = '(a product photo was sent to the customer here)';

/**
 * What the agent remembers about a rich reply it just sent.
 *
 * The `items.length > 3` test on choices looks like it doesn't belong in a
 * channel-neutral file, and strictly it doesn't — it's here so the note text
 * comes out identical to the pre-refactor behaviour, where more than three
 * options became a WhatsApp list and so got the "menu" note. It only affects a
 * string in the model's own history; collapse it to NOTE_OPTIONS whenever
 * that's worth a behaviour change.
 */
export function richMemoryNote(reply: AgentReply): string {
  switch (reply.type) {
    case 'image':
      return NOTE_PHOTO;
    case 'card':
      return reply.imageUrl ? NOTE_CARD : NOTE_OPTIONS;
    case 'menu':
      return NOTE_MENU;
    case 'carousel':
      return NOTE_MENU;
    case 'choices':
      return reply.items.length > 3 ? NOTE_MENU : NOTE_OPTIONS;
    default:
      return '';
  }
}
