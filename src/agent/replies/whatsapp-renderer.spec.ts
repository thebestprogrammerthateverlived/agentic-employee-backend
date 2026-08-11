/**
 * Golden tests for the WhatsApp renderer.
 *
 * The presentation tools used to build Meta payloads inline; they now build a
 * channel-neutral AgentReply that this renderer converts. Every expected value
 * below was transcribed from the pre-refactor code, so these tests are the
 * evidence that the refactor changed nothing a WhatsApp customer can see —
 * and the guard that stops a future edit changing it by accident.
 *
 * They're pure functions: no DB, no Redis, no network, no LLM.
 */

import {
  buildCategoryMenuMessage,
  buildProductMenuMessage,
} from '../tools/presentation.tool';
import type { AgentReply } from './agent-reply.types';
import { renderForWhatsapp } from './whatsapp-renderer';
import { renderForWeb } from './web-renderer';

describe('renderForWhatsapp', () => {
  describe('product menu', () => {
    const products = [
      { id: 'p1', name: 'Nike Air Max 90', price: 85000, description: 'Classic runner' },
      { id: 'p2', name: 'Adidas Samba', price: 62000, description: null },
    ];

    it('renders the exact interactive_list the tool used to build', () => {
      const menu = buildProductMenuMessage(products, {
        intro: 'Here are our sneakers:',
        footer: 'Showing 2 of 18',
      })!;

      expect(renderForWhatsapp(menu)).toEqual({
        type: 'interactive_list',
        body: 'Here are our sneakers:',
        buttonText: 'View products',
        footer: 'Showing 2 of 18',
        sections: [
          {
            rows: [
              { id: 'prod:p1', title: 'Nike Air Max 90', description: '₦85,000 · Classic runner' },
              { id: 'prod:p2', title: 'Adidas Samba', description: '₦62,000' },
            ],
          },
        ],
      });
    });

    it('defaults the intro and button label exactly as before', () => {
      const rendered = renderForWhatsapp(buildProductMenuMessage(products)!);
      expect(rendered).toMatchObject({
        body: 'Here are a few options — tap one to see it:',
        buttonText: 'View products',
      });
      // No footer key at all when none was given — not an empty string.
      expect(rendered).not.toHaveProperty('footer');
    });

    it('stays a list even with a single product', () => {
      const menu = buildProductMenuMessage([products[0]], { intro: 'This one:' })!;
      expect(renderForWhatsapp(menu).type).toBe('interactive_list');
    });

    it('caps WhatsApp at 10 rows while the neutral reply keeps every item', () => {
      const many = Array.from({ length: 18 }, (_, i) => ({
        id: `p${i}`,
        name: `Product ${i}`,
        price: 1000 * i,
        description: null,
      }));
      const menu = buildProductMenuMessage(many, { intro: 'Lots:' })!;

      expect(menu.items).toHaveLength(18);
      const rendered = renderForWhatsapp(menu);
      expect(rendered.type).toBe('interactive_list');
      if (rendered.type !== 'interactive_list') throw new Error('unreachable');
      expect(rendered.sections[0].rows).toHaveLength(10);
      // The web widget has no such cap — that's the point of the split.
      expect(renderForWeb(menu)).toMatchObject({ type: 'menu', totalCount: 18 });
    });

    it('returns null for an empty catalogue so callers fall back to text', () => {
      expect(buildProductMenuMessage([], { intro: 'x' })).toBeNull();
    });

    it('truncates a long row title to 24 chars with an ellipsis', () => {
      const menu = buildProductMenuMessage(
        [
          {
            id: 'p9',
            name: 'Super Ultra Mega Comfortable Running Shoe',
            price: 1000,
            description: null,
          },
        ],
        { intro: 'x' },
      )!;
      const rendered = renderForWhatsapp(menu);
      if (rendered.type !== 'interactive_list') throw new Error('unreachable');
      const title = rendered.sections[0].rows[0].title;
      expect(title).toBe('Super Ultra Mega Comfor…');
      expect(title).toHaveLength(24);
    });
  });

  describe('category menu', () => {
    it('uses reply buttons for three or fewer categories', () => {
      const menu = buildCategoryMenuMessage(['Footwear', 'Bags'], 'Welcome to DrippyHub!')!;
      expect(renderForWhatsapp(menu)).toEqual({
        type: 'interactive_buttons',
        body: 'Welcome to DrippyHub!',
        buttons: [
          { id: 'cat:footwear', title: 'Footwear' },
          { id: 'cat:bags', title: 'Bags' },
        ],
      });
    });

    it('switches to a Browse list above three categories', () => {
      const menu = buildCategoryMenuMessage(
        ['Footwear', 'Bags', 'Watches', 'Joggers'],
        'What are you after?',
      )!;
      expect(renderForWhatsapp(menu)).toEqual({
        type: 'interactive_list',
        body: 'What are you after?',
        buttonText: 'Browse',
        sections: [
          {
            rows: [
              { id: 'cat:footwear', title: 'Footwear' },
              { id: 'cat:bags', title: 'Bags' },
              { id: 'cat:watches', title: 'Watches' },
              { id: 'cat:joggers', title: 'Joggers' },
            ],
          },
        ],
      });
    });

    it('drops blank categories and returns null when none survive', () => {
      expect(buildCategoryMenuMessage(['', '   '], 'hi')).toBeNull();
    });
  });

  describe('product card', () => {
    const base = {
      type: 'card' as const,
      title: 'Nike Air Max 90',
      body: 'Nike Air Max 90 — ₦85,000\nClassic runner',
      buttons: [
        { id: 'buy:p1', title: 'Buy now' },
        { id: 'browse-more', title: 'See other items' },
      ],
    };

    it('puts the photo in the header when the product has one', () => {
      const rendered = renderForWhatsapp({
        ...base,
        imageUrl: 'https://cdn.example.com/air-max.jpg',
      });
      expect(rendered).toEqual({
        type: 'interactive_buttons',
        body: 'Nike Air Max 90 — ₦85,000\nClassic runner',
        headerImageUrl: 'https://cdn.example.com/air-max.jpg',
        buttons: base.buttons,
      });
      // Meta allows one header only — a text header must NOT also be set.
      expect(rendered).not.toHaveProperty('header');
    });

    it('falls back to a text header when there is no photo', () => {
      const rendered = renderForWhatsapp(base);
      expect(rendered).toEqual({
        type: 'interactive_buttons',
        body: 'Nike Air Max 90 — ₦85,000\nClassic runner',
        header: 'Nike Air Max 90',
        buttons: base.buttons,
      });
      expect(rendered).not.toHaveProperty('headerImageUrl');
    });
  });

  describe('choices', () => {
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `choice:o${i}`, title: `Option ${i}` }));

    it('renders two or three choices as buttons', () => {
      const reply: AgentReply = {
        type: 'choices',
        body: 'What would you like to do?',
        buttonText: 'Choose',
        items: items(2),
      };
      expect(renderForWhatsapp(reply)).toEqual({
        type: 'interactive_buttons',
        body: 'What would you like to do?',
        buttons: items(2),
      });
    });

    it('renders more than three as a Choose list', () => {
      const reply: AgentReply = {
        type: 'choices',
        body: 'Pick one:',
        buttonText: 'Choose',
        items: items(5),
      };
      expect(renderForWhatsapp(reply)).toEqual({
        type: 'interactive_list',
        body: 'Pick one:',
        buttonText: 'Choose',
        sections: [{ rows: items(5) }],
      });
    });
  });

  it('renders a link as a cta_url', () => {
    expect(
      renderForWhatsapp({
        type: 'link',
        body: 'Tap below to pay.',
        buttonText: 'Pay now',
        url: 'https://checkout.flutterwave.com/x',
      }),
    ).toEqual({
      type: 'cta_url',
      body: 'Tap below to pay.',
      buttonText: 'Pay now',
      url: 'https://checkout.flutterwave.com/x',
    });
  });

  it('renders plain text unchanged', () => {
    expect(renderForWhatsapp({ type: 'text', body: 'Hello!' })).toEqual({
      type: 'text',
      body: 'Hello!',
    });
  });
});
