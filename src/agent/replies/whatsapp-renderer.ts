/**
 * AgentReply → Meta WhatsApp Cloud API payload.
 *
 * Every WhatsApp-specific constraint lives in this file and nowhere else: the
 * character caps, the 10-row list limit, and the rule that three or fewer
 * options become reply buttons while more become a list. Callers describe what
 * they want shown; this decides how WhatsApp can show it.
 *
 * Limits are Cloud API v25.0 — reply buttons ≤3 with titles ≤20; lists ≤10 rows
 * total with row titles ≤24, row descriptions ≤72, and an action button ≤20;
 * bodies ≤1024; footers ≤60. Ref: docs/meta-whatsapp-cloud-api-reference-2026.md
 */

import type {
  OutboundMessage,
  OutboundInteractiveButtons,
  OutboundInteractiveList,
} from '../../whatsapp/types/webhook-payload.types';
import type { AgentReply, AgentReplyItem } from './agent-reply.types';

const BTN_TITLE_MAX = 20;
const ROW_TITLE_MAX = 24;
const ROW_DESC_MAX = 72;
const LIST_BUTTON_MAX = 20;
const FOOTER_MAX = 60;
const BODY_MAX = 1024;
const HEADER_MAX = 60;
const MAX_ROWS = 10;
/** Above this many options WhatsApp can't use reply buttons, so it's a list. */
const MAX_BUTTONS = 3;

function truncate(s: string, max: number): string {
  const t = (s ?? '').trim();
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function asButtons(items: AgentReplyItem[]): OutboundInteractiveButtons['buttons'] {
  return items.slice(0, MAX_BUTTONS).map((i) => ({
    id: i.id,
    title: truncate(i.title, BTN_TITLE_MAX),
  }));
}

function asRows(items: AgentReplyItem[]): OutboundInteractiveList['sections'][number]['rows'] {
  return items.slice(0, MAX_ROWS).map((i) => ({
    id: i.id,
    title: truncate(i.title, ROW_TITLE_MAX),
    // A row with an empty description is worse than no description at all —
    // Meta renders the blank line.
    ...(i.subtitle ? { description: truncate(i.subtitle, ROW_DESC_MAX) } : {}),
  }));
}

/**
 * Render one reply as a single WhatsApp message.
 *
 * Note the asymmetry between `menu` and `choices`: a menu is always a list even
 * when it holds two products (a product menu should read as a menu), whereas
 * choices collapse to buttons when there are few. That reproduces exactly what
 * the presentation tools built before this renderer existed.
 */
export function renderForWhatsapp(reply: AgentReply): OutboundMessage {
  switch (reply.type) {
    case 'text':
      return { type: 'text', body: reply.body };

    case 'image':
      return {
        type: 'image',
        link: reply.imageUrl,
        ...(reply.caption ? { caption: truncate(reply.caption, BODY_MAX) } : {}),
      };

    case 'card':
      return {
        type: 'interactive_buttons',
        body: truncate(reply.body, BODY_MAX),
        // Meta allows exactly ONE header. An image header is the whole point of
        // a product card, so it wins; the title is the fallback header without one.
        ...(reply.imageUrl
          ? { headerImageUrl: reply.imageUrl }
          : { header: truncate(reply.title, HEADER_MAX) }),
        buttons: asButtons(reply.buttons),
      };

    case 'carousel':
      return {
        type: 'carousel',
        ...(reply.headerText ? { headerText: truncate(reply.headerText, HEADER_MAX) } : {}),
        ...(reply.bodyText ? { bodyText: truncate(reply.bodyText, BODY_MAX) } : {}),
        cards: reply.cards.map((card) => ({
          imageUrl: card.imageUrl,
          bodyText: truncate(card.bodyText, 160),
          buttons: card.buttons.slice(0, 3).map((btn) => ({
            id: btn.id,
            title: truncate(btn.title, BTN_TITLE_MAX),
          })),
        })),
      };

    case 'menu':
      return {
        type: 'interactive_list',
        body: truncate(reply.body, BODY_MAX),
        buttonText: truncate(reply.buttonText || 'View products', LIST_BUTTON_MAX),
        ...(reply.footer ? { footer: truncate(reply.footer, FOOTER_MAX) } : {}),
        sections: [{ rows: asRows(reply.items) }],
      };

    case 'choices':
      if (reply.items.length <= MAX_BUTTONS) {
        return {
          type: 'interactive_buttons',
          body: truncate(reply.body, BODY_MAX),
          ...(reply.footer ? { footer: truncate(reply.footer, FOOTER_MAX) } : {}),
          buttons: asButtons(reply.items),
        };
      }
      return {
        type: 'interactive_list',
        body: truncate(reply.body, BODY_MAX),
        buttonText: truncate(reply.buttonText || 'Choose', LIST_BUTTON_MAX),
        ...(reply.footer ? { footer: truncate(reply.footer, FOOTER_MAX) } : {}),
        sections: [{ rows: asRows(reply.items) }],
      };

    case 'link':
      return {
        type: 'cta_url',
        body: truncate(reply.body, BODY_MAX),
        buttonText: truncate(reply.buttonText, LIST_BUTTON_MAX),
        url: reply.url,
        ...(reply.header ? { header: truncate(reply.header, HEADER_MAX) } : {}),
        ...(reply.footer ? { footer: truncate(reply.footer, FOOTER_MAX) } : {}),
      };
  }
}

// ---------------------------------------------------------------------------
// Transcript helpers (WhatsApp payload in, human-readable text out)
// ---------------------------------------------------------------------------
// These describe what was actually SENT, so they take the rendered payload
// rather than the neutral reply — the transcript should reflect the message the
// customer really received (a 3-category menu is buttons, not a list).

/**
 * One-line description of a rich message, used to (a) record what the agent
 * showed into its own memory and (b) persist something readable on
 * Message.content so the owner's chat screen isn't blank for a card or menu.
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
    case 'carousel': {
      const items = msg.cards
        .map((c) => c.bodyText.split('\n')[0])
        .join(' · ');
      const intro = msg.bodyText || msg.headerText || 'Product carousel';
      return `${intro}\n[carousel: ${items}]`;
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

/** Message.messageType tag for a rich outbound message. */
export function richMessageType(msg: OutboundMessage): string {
  switch (msg.type) {
    case 'image':
      return 'image';
    case 'interactive_buttons':
      return 'buttons';
    case 'carousel':
      return 'carousel';
    case 'interactive_list':
      return 'list';
    case 'cta_url':
      return 'cta_url';
    default:
      return 'text';
  }
}

/** The image a rich message carries, for Message.attachments. */
export function richMessageImageUrl(msg: OutboundMessage): string | null {
  if (msg.type === 'image') return msg.link;
  if (msg.type === 'interactive_buttons' && msg.headerImageUrl) {
    return msg.headerImageUrl;
  }
  if (msg.type === 'carousel' && msg.cards.length > 0) {
    // Return the first card's image for Message.attachments
    return msg.cards[0].imageUrl;
  }
  return null;
}
