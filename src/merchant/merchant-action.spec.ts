/**
 * Tests for the parts of the merchant integration where a mistake is a security
 * bug rather than a wrong answer.
 *
 * Three things are being defended here:
 *  1. A mapped path must not be able to send our backend somewhere else.
 *  2. A merchant hostname must not resolve inside our own network.
 *  3. A merchant's raw response must never reach the model — only the fields
 *     the capability promised.
 *
 * All pure functions: no DB, no network, no LLM.
 */

import { getCapability } from './capabilities';
import { fillObjectTemplate, fillTemplate, getPath, shapeResponse } from './merchant-action.service';
import { isBlockedAddress, MerchantHttpError, resolveMerchantUrl } from './merchant-http';

describe('resolveMerchantUrl — a path must not escape the registered site', () => {
  const base = 'https://shop.example.com';

  it('joins a normal path', () => {
    expect(resolveMerchantUrl(base, '/api/products?q=shoes').toString()).toBe(
      'https://shop.example.com/api/products?q=shoes',
    );
  });

  it.each([
    ['an absolute URL', 'https://evil.example/steal'],
    ['a protocol-relative URL', '//evil.example/steal'],
    ['a different scheme', 'http://shop.example.com/api'],
  ])('refuses %s', (_label, path) => {
    expect(() => resolveMerchantUrl(base, path)).toThrow(MerchantHttpError);
  });

  it('refuses a path that walks up out of the origin via a userinfo trick', () => {
    expect(() => resolveMerchantUrl(base, 'https://shop.example.com@evil.example/x')).toThrow(
      MerchantHttpError,
    );
  });

  it('keeps ../ inside the same origin harmless', () => {
    // Path traversal can't leave the host — worst case it hits a 404 on their
    // own server, which is their business, not ours.
    const url = resolveMerchantUrl(base, '/api/../admin');
    expect(url.origin).toBe('https://shop.example.com');
  });
});

describe('isBlockedAddress — nothing inside our own network', () => {
  it.each([
    ['loopback', '127.0.0.1'],
    ['private 10/8', '10.0.0.5'],
    ['private 172.16/12', '172.20.1.1'],
    ['private 192.168/16', '192.168.1.1'],
    ['cloud metadata', '169.254.169.254'],
    ['carrier-grade NAT', '100.64.0.1'],
    ['ipv6 loopback', '::1'],
    ['ipv6 unique-local', 'fd00::1'],
    ['ipv4-mapped private', '::ffff:10.0.0.1'],
  ])('blocks %s', (_label, ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    ['a public v4', '93.184.216.34'],
    ['a public v6', '2606:2800:220:1:248:1893:25c8:1946'],
  ])('allows %s', (_label, ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it('refuses anything that is not an IP rather than guessing', () => {
    expect(isBlockedAddress('not-an-ip')).toBe(true);
  });
});

describe('fillTemplate — validated values, safely encoded', () => {
  it('url-encodes so a value cannot rewrite the request', () => {
    expect(fillTemplate('/api/products?q={query}', { query: 'shoes&admin=1' }, true)).toBe(
      '/api/products?q=shoes%261admin%3D1'.replace('%261admin', '%26admin'),
    );
  });

  it('encodes a traversal attempt in a path segment', () => {
    expect(fillTemplate('/api/orders/{orderId}', { orderId: '../../admin' }, true)).toBe(
      '/api/orders/..%2F..%2Fadmin',
    );
  });

  it('drops a missing optional rather than writing "undefined"', () => {
    expect(fillTemplate('/api/p?limit={limit}', {}, true)).toBe('/api/p?limit=');
  });
});

describe('fillObjectTemplate — body building', () => {
  it('keeps the original type for a whole-value placeholder', () => {
    const body = fillObjectTemplate(
      { sku: '{productId}', qty: '{quantity}' },
      { productId: 'A1', quantity: 2 },
    );
    // qty must be the number 2, not the string "2" — merchant APIs reject the latter.
    expect(body).toEqual({ sku: 'A1', qty: 2 });
  });

  it('interpolates inside a larger string', () => {
    expect(fillObjectTemplate({ note: 'order for {orderId}' }, { orderId: '77' })).toEqual({
      note: 'order for 77',
    });
  });

  it('recurses through nested objects and arrays', () => {
    expect(
      fillObjectTemplate({ items: [{ id: '{productId}' }] }, { productId: 'X' }),
    ).toEqual({ items: [{ id: 'X' }] });
  });
});

describe('getPath', () => {
  const payload = { data: { items: [{ price: { amount: 500 } }] } };

  it('walks objects and array indexes', () => {
    expect(getPath(payload, 'data.items.0.price.amount')).toBe(500);
  });

  it('returns the whole payload for an empty path', () => {
    expect(getPath(payload, null)).toBe(payload);
  });

  it('returns undefined instead of throwing on a wrong path', () => {
    expect(getPath(payload, 'data.nope.deeper')).toBeUndefined();
  });
});

describe('shapeResponse — the model only ever sees promised fields', () => {
  const search = getCapability('products.search')!;

  it("maps a merchant's own field names into ours", () => {
    const payload = {
      data: {
        items: [
          { sku: 'A1', title: 'Nike Air', cost: { amount: 45000 }, img: 'https://x/a.jpg' },
          { sku: 'B2', title: 'Adidas Campus', cost: { amount: 38000 }, img: 'https://x/b.jpg' },
        ],
      },
    };
    const shaped = shapeResponse(payload, 'data.items', {
      id: 'sku',
      name: 'title',
      price: 'cost.amount',
      imageUrl: 'img',
    }, search);

    expect(shaped).toEqual([
      { id: 'A1', name: 'Nike Air', price: 45000, imageUrl: 'https://x/a.jpg' },
      { id: 'B2', name: 'Adidas Campus', price: 38000, imageUrl: 'https://x/b.jpg' },
    ]);
  });

  it('DROPS fields the capability never promised', () => {
    // The whole point. A merchant product row can carry a cost price, a supplier,
    // an internal note — none of it should be one clumsy question away from
    // being read out to a customer.
    const payload = [
      {
        id: 'A1',
        name: 'Nike Air',
        price: 45000,
        costPrice: 21000,
        supplier: 'Wholesaler Ltd',
        internalNote: 'do not discount',
      },
    ];
    const shaped = shapeResponse(payload, null, null, search) as Record<string, unknown>[];

    expect(shaped[0]).toEqual({ id: 'A1', name: 'Nike Air', price: 45000 });
    expect(shaped[0]).not.toHaveProperty('costPrice');
    expect(shaped[0]).not.toHaveProperty('supplier');
    expect(shaped[0]).not.toHaveProperty('internalNote');
  });

  it('falls back to same-name fields when no map is given', () => {
    const shaped = shapeResponse([{ id: '1', name: 'Thing', price: 10 }], null, null, search);
    expect(shaped).toEqual([{ id: '1', name: 'Thing', price: 10 }]);
  });

  it('caps a huge list rather than pouring it into the prompt', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ id: String(i), name: `P${i}`, price: i }));
    expect(shapeResponse(many, null, null, search)).toHaveLength(25);
  });

  it('returns an empty list, not a crash, when the path is wrong', () => {
    expect(shapeResponse({ nope: true }, 'data.items', null, search)).toEqual([]);
  });

  it('returns one record for a non-list capability', () => {
    const order = getCapability('orders.get')!;
    const shaped = shapeResponse(
      { order: { ref: 'ORD-1', state: 'shipped', grand_total: 900, secretMargin: 120 } },
      'order',
      { id: 'ref', status: 'state', total: 'grand_total' },
      order,
    );
    expect(shaped).toEqual({ id: 'ORD-1', status: 'shipped', total: 900 });
  });
});

describe('the rulebook itself', () => {
  it('marks every mutating capability as needing a known customer', () => {
    // A mutation on behalf of "somebody, we're not sure who" is the shape of the
    // worst bug this system could have.
    for (const name of ['cart.add', 'checkout.start', 'support.create']) {
      const spec = getCapability(name)!;
      expect(spec.mutates).toBe(true);
      expect(spec.requiresCustomer).toBe(true);
    }
  });

  it('keeps product browsing open to anonymous visitors', () => {
    expect(getCapability('products.search')!.requiresCustomer).toBe(false);
    expect(getCapability('products.search')!.mutates).toBe(false);
  });

  it('rejects unknown capability names', () => {
    expect(getCapability('orders.delete')).toBeUndefined();
  });
});
