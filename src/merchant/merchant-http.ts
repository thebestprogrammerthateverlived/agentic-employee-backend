import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Outbound safety for merchant API calls.
 *
 * This file exists because of one specific danger: a seller (or anyone who can
 * edit their mapping) supplies a URL, and our backend then fetches it. Our
 * backend sits inside a private network with a database, a Redis instance and
 * cloud metadata endpoints that trust anything local. A URL pointing at
 * `http://169.254.169.254/` or `http://localhost:5432` turns a helpful
 * integration into a way to read our infrastructure from the inside. That class
 * of bug is server-side request forgery, and the defence has to be here, before
 * the request, not in a code review.
 *
 * Three rules:
 *  1. Only http/https, and only https once we're in production.
 *  2. The final URL must stay on the merchant's registered host — a mapping
 *     path can't escape to another origin.
 *  3. The host must not resolve to a private, loopback, link-local or
 *     otherwise-internal address.
 */

/** Ranges that must never be reachable from a merchant mapping. */
function isBlockedIpv4(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return true;
  const [a, b] = p;
  if (a === 0) return true; // "this" network
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local — cloud metadata lives here
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v === '::' || v === '::1') return true; // unspecified / loopback
  if (v.startsWith('fe80')) return true; // link-local
  if (v.startsWith('fc') || v.startsWith('fd')) return true; // unique local
  // IPv4-mapped (::ffff:10.0.0.1) — judge by the embedded v4 address.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return isBlockedIpv4(mapped[1]);
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return true; // not an IP at all — refuse rather than guess
}

export class MerchantHttpError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    /** True when the merchant's API is at fault (timeout, 5xx, unreachable). */
    readonly merchantFault = true,
  ) {
    super(message);
    this.name = 'MerchantHttpError';
  }
}

/**
 * Join a mapping path onto the registered base URL and prove it didn't escape.
 *
 * `new URL(path, base)` handles the awkward cases correctly — a path of
 * `//evil.com/x` or `https://evil.com` would otherwise silently become a
 * different origin. We build it and then check the origin still matches, rather
 * than trying to sanitise the string.
 */
export function resolveMerchantUrl(baseUrl: string, path: string): URL {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new MerchantHttpError(`Integration base URL is not a valid address: ${baseUrl}`, undefined, false);
  }

  let url: URL;
  try {
    url = new URL(path, base);
  } catch {
    throw new MerchantHttpError(`Mapped path is not a valid address: ${path}`, undefined, false);
  }

  if (url.origin !== base.origin) {
    throw new MerchantHttpError(
      `Mapped path points outside the registered website (${url.origin} vs ${base.origin})`,
      undefined,
      false,
    );
  }
  return url;
}

/** Reject anything that resolves inside our own network before we send it. */
export async function assertPublicHost(url: URL, allowPrivate: boolean): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new MerchantHttpError(`Only http and https are allowed (got ${url.protocol})`, undefined, false);
  }
  if (allowPrivate) return; // local development against a merchant API on localhost

  const literal = isIP(url.hostname);
  if (literal) {
    if (isBlockedAddress(url.hostname)) {
      throw new MerchantHttpError('That address is not reachable from our servers', undefined, false);
    }
    return;
  }

  let records: { address: string }[];
  try {
    records = await lookup(url.hostname, { all: true });
  } catch {
    throw new MerchantHttpError(`Could not find the website ${url.hostname}`);
  }
  if (!records.length || records.some((r) => isBlockedAddress(r.address))) {
    // `some`, not `every`: a name that resolves to one public and one private
    // address is a classic way to smuggle a request inward.
    throw new MerchantHttpError('That address is not reachable from our servers', undefined, false);
  }
}

/**
 * Fetch with a hard deadline.
 *
 * A merchant API that hangs would otherwise hold a conversation open for as long
 * as it likes, and the visitor watches a spinner. The timeout is per-integration
 * and small by default.
 */
export async function fetchWithTimeout(
  url: URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: 'manual' });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new MerchantHttpError(`The website didn't respond within ${timeoutMs}ms`);
    }
    throw new MerchantHttpError(
      `Could not reach the website: ${err instanceof Error ? err.message : 'unknown error'}`,
    );
  } finally {
    clearTimeout(timer);
  }
}
