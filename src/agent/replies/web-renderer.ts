/**
 * AgentReply → JSON for the website widget.
 *
 * The web has none of WhatsApp's limits: no 10-row cap, no 24-character row
 * titles, no "an image header means you can't have a text header" rule. So this
 * renderer mostly passes content through at full length, and can attach a
 * thumbnail to every row where WhatsApp could only show text.
 *
 * The shape below is a deliberate **wire contract** with the widget rather than
 * a re-export of AgentReply. Once a browser somewhere is parsing this, changing
 * an internal type must not silently change what ships to it — this file is
 * where that break becomes visible.
 *
 * Nothing here renders HTML. Values are plain data and the widget is
 * responsible for escaping them; concatenating merchant product names into
 * markup on this side would put an injection hole in every embedding site.
 */

import type { AgentReply, AgentReplyItem } from './agent-reply.types';

export interface WebReplyOption {
  id: string;
  title: string;
  subtitle?: string;
  imageUrl?: string;
}

export type WebReply =
  | { type: 'text'; body: string }
  | { type: 'image'; imageUrl: string; caption?: string }
  | { type: 'card'; title: string; body: string; imageUrl?: string; buttons: WebReplyOption[] }
  | {
      type: 'menu';
      body: string;
      items: WebReplyOption[];
      footer?: string;
      /** How many items exist in total, when the caller trimmed the list. */
      totalCount: number;
    }
  | { type: 'choices'; body: string; items: WebReplyOption[]; footer?: string }
  | { type: 'link'; body: string; url: string; buttonText: string; header?: string; footer?: string };

function toOption(item: AgentReplyItem): WebReplyOption {
  return {
    id: item.id,
    title: item.title,
    ...(item.subtitle ? { subtitle: item.subtitle } : {}),
    ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
  };
}

export function renderForWeb(reply: AgentReply): WebReply {
  switch (reply.type) {
    case 'text':
      return { type: 'text', body: reply.body };

    case 'image':
      return {
        type: 'image',
        imageUrl: reply.imageUrl,
        ...(reply.caption ? { caption: reply.caption } : {}),
      };

    case 'card':
      return {
        type: 'card',
        title: reply.title,
        body: reply.body,
        ...(reply.imageUrl ? { imageUrl: reply.imageUrl } : {}),
        buttons: reply.buttons.map(toOption),
      };

    case 'menu':
      // No slicing: a product grid in a browser can scroll. `buttonText` is
      // dropped because there's no list-opening control to label — the widget
      // draws the items inline.
      return {
        type: 'menu',
        body: reply.body,
        items: reply.items.map(toOption),
        ...(reply.footer ? { footer: reply.footer } : {}),
        totalCount: reply.items.length,
      };

    case 'choices':
      // Always rendered as a flat set of buttons. The three-option cutoff that
      // WhatsApp needs is meaningless here.
      return {
        type: 'choices',
        body: reply.body,
        items: reply.items.map(toOption),
        ...(reply.footer ? { footer: reply.footer } : {}),
      };

    case 'link':
      return {
        type: 'link',
        body: reply.body,
        url: reply.url,
        buttonText: reply.buttonText,
        ...(reply.header ? { header: reply.header } : {}),
        ...(reply.footer ? { footer: reply.footer } : {}),
      };

    case 'carousel':
      return {
        type: 'menu',
        body: reply.bodyText ?? 'Browse products',
        items: reply.cards.map((c) => toOption({ id: c.buttons[0]?.id ?? c.bodyText, title: c.bodyText })),
        totalCount: reply.cards.length,
      };
  }
}
