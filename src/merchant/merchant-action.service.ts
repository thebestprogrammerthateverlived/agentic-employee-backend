import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../common/config/env.config';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { getCapability, type CapabilitySpec } from './capabilities';
import {
  assertPublicHost,
  fetchWithTimeout,
  MerchantHttpError,
  resolveMerchantUrl,
} from './merchant-http';

/** Trip the breaker after this many failures in a row. */
const FAILURE_THRESHOLD = 5;
/** How long the breaker stays open once tripped. */
const BREAKER_OPEN_MS = 60_000;
/** Cap on how much of a merchant response we'll read. */
const MAX_RESPONSE_BYTES = 512 * 1024;
/** Cap on list length handed to the model, whatever the merchant returned. */
const MAX_RECORDS = 25;

export interface MerchantCallContext {
  businessId: string;
  conversationId?: string;
  /** Who the merchant's own server vouched for. Absent = anonymous visitor. */
  customerRef?: string;
}

export type MerchantCallResult =
  | { ok: true; data: unknown }
  | { ok: false; reason: string };

/**
 * Calls a merchant's own backend on the agent's behalf.
 *
 * Every capability the agent can invoke against a seller's website funnels
 * through `invoke()`. The order of checks matters and is deliberate: the cheap,
 * local refusals happen before we spend a network round trip or touch a
 * merchant's system, and the safety flags are read from the database rather than
 * trusted from the caller.
 *
 * What this never does: run anything in the visitor's browser, or hand the model
 * a merchant's raw response. Both are covered below.
 */
@Injectable()
export class MerchantActionService {
  private readonly logger = new Logger(MerchantActionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  /** Enabled capabilities for a business — what the tool builder turns into tools. */
  async enabledCapabilities(businessId: string): Promise<string[]> {
    const integration = await this.prisma.merchantIntegration.findUnique({
      where: { businessId },
      select: {
        enabled: true,
        readOnly: true,
        actions: { where: { enabled: true }, select: { capability: true } },
      },
    });
    if (!integration?.enabled) return [];

    return integration.actions
      .map((a) => a.capability)
      .filter((name) => {
        const spec = getCapability(name);
        if (!spec) return false;
        // A read-only integration simply doesn't expose its mutating tools —
        // better that the model never sees them than that it tries and is
        // refused, which reads to a customer as the AI being broken.
        return !(integration.readOnly && spec.mutates);
      });
  }

  async invoke(
    capabilityName: string,
    rawArgs: Record<string, unknown>,
    ctx: MerchantCallContext,
  ): Promise<MerchantCallResult> {
    const spec = getCapability(capabilityName);
    if (!spec) return { ok: false, reason: `Unknown capability ${capabilityName}` };

    const integration = await this.prisma.merchantIntegration.findUnique({
      where: { businessId: ctx.businessId },
      include: { actions: { where: { capability: capabilityName, enabled: true } } },
    });

    if (!integration?.enabled) {
      return { ok: false, reason: 'This shop is not connected to its website yet.' };
    }
    const action = integration.actions[0];
    if (!action) {
      return { ok: false, reason: `This shop has not connected ${capabilityName}.` };
    }
    if (spec.mutates && integration.readOnly) {
      return { ok: false, reason: 'This shop has the assistant in read-only mode.' };
    }
    // The identity check. `customerRef` is only ever set from a session the
    // MERCHANT's server signed — never from anything the browser claimed — so
    // this is the line that stops one visitor reading another's orders.
    if (spec.requiresCustomer && !ctx.customerRef) {
      return {
        ok: false,
        reason: 'The customer needs to be signed in on the shop before I can do that.',
      };
    }
    if (integration.openedUntil && integration.openedUntil > new Date()) {
      return { ok: false, reason: "The shop's system isn't responding right now." };
    }

    // Validate BEFORE anything is interpolated. Everything downstream builds a
    // URL or a body out of these values, so they must be known-good first.
    const parsed = spec.input.safeParse(rawArgs);
    if (!parsed.success) {
      return { ok: false, reason: `Invalid arguments: ${parsed.error.issues[0]?.message ?? 'bad input'}` };
    }
    const args = parsed.data as Record<string, unknown>;

    const started = Date.now();
    try {
      const data = await this.perform(integration, action, spec, args);
      await this.recordSuccess(integration.id, capabilityName, args, ctx, Date.now() - started);
      return { ok: true, data };
    } catch (err) {
      const httpErr = err instanceof MerchantHttpError ? err : undefined;
      const message = err instanceof Error ? err.message : 'Unknown error';
      await this.recordFailure(
        integration.id,
        capabilityName,
        args,
        ctx,
        Date.now() - started,
        message,
        httpErr?.statusCode,
        httpErr?.merchantFault ?? true,
      );
      this.logger.warn(`[merchant ${ctx.businessId}] ${capabilityName} failed: ${message}`);
      return { ok: false, reason: "I couldn't reach the shop's system just now." };
    }
  }

  // -------------------------------------------------------------------------

  private async perform(
    integration: { baseUrl: string; authType: string; authHeaderName: string | null; credentialEnc: string | null; timeoutMs: number },
    action: { method: string; path: string; bodyTemplate: unknown; resultPath: string | null; responseMap: unknown },
    spec: CapabilitySpec,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const path = fillTemplate(action.path, args, true);
    const url = resolveMerchantUrl(integration.baseUrl, path);

    // Local dev commonly points at a merchant API on localhost; production must
    // never be able to reach inside our own network.
    const allowPrivate = this.config.get('NODE_ENV', { infer: true }) !== 'production';
    await assertPublicHost(url, allowPrivate);

    const headers: Record<string, string> = { Accept: 'application/json' };
    const secret = integration.credentialEnc
      ? this.encryption.decrypt(integration.credentialEnc)
      : null;
    if (secret) {
      if (integration.authType === 'BEARER') headers.Authorization = `Bearer ${secret}`;
      else if (integration.authType === 'BASIC') {
        headers.Authorization = `Basic ${Buffer.from(secret).toString('base64')}`;
      } else if (integration.authType === 'HEADER' && integration.authHeaderName) {
        headers[integration.authHeaderName] = secret;
      }
    }

    const method = action.method.toUpperCase();
    let body: string | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const template = (action.bodyTemplate as Record<string, unknown> | null) ?? args;
      body = JSON.stringify(fillObjectTemplate(template, args));
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetchWithTimeout(url, { method, headers, body }, integration.timeoutMs);

    // redirect:'manual' means a 3xx arrives here rather than being followed —
    // following one would let a merchant bounce us to an address we already
    // refused.
    if (res.status >= 300 && res.status < 400) {
      throw new MerchantHttpError('The website redirected the request', res.status, false);
    }
    if (!res.ok) {
      throw new MerchantHttpError(`The website returned ${res.status}`, res.status);
    }

    const text = await readCapped(res, MAX_RESPONSE_BYTES);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new MerchantHttpError('The website did not return JSON');
    }

    return shapeResponse(payload, action.resultPath, action.responseMap as Record<string, string> | null, spec);
  }

  private async recordSuccess(
    integrationId: string,
    capability: string,
    args: Record<string, unknown>,
    ctx: MerchantCallContext,
    durationMs: number,
  ): Promise<void> {
    await Promise.all([
      this.prisma.merchantIntegration.update({
        where: { id: integrationId },
        data: { consecutiveFailures: 0, openedUntil: null, lastOkAt: new Date() },
      }),
      this.prisma.merchantActionLog.create({
        data: {
          integrationId,
          capability,
          conversationId: ctx.conversationId,
          customerRef: ctx.customerRef,
          args: args as object,
          ok: true,
          durationMs,
        },
      }),
    ]);
  }

  private async recordFailure(
    integrationId: string,
    capability: string,
    args: Record<string, unknown>,
    ctx: MerchantCallContext,
    durationMs: number,
    error: string,
    statusCode: number | undefined,
    merchantFault: boolean,
  ): Promise<void> {
    // Only a merchant-side fault counts toward the breaker. A bad mapping or a
    // blocked address is our configuration problem and would otherwise trip the
    // breaker on a shop whose API is perfectly healthy.
    const current = await this.prisma.merchantIntegration.findUnique({
      where: { id: integrationId },
      select: { consecutiveFailures: true },
    });
    const failures = merchantFault ? (current?.consecutiveFailures ?? 0) + 1 : (current?.consecutiveFailures ?? 0);

    await Promise.all([
      this.prisma.merchantIntegration.update({
        where: { id: integrationId },
        data: {
          consecutiveFailures: failures,
          openedUntil:
            failures >= FAILURE_THRESHOLD ? new Date(Date.now() + BREAKER_OPEN_MS) : undefined,
          lastErrorAt: new Date(),
          lastError: error.slice(0, 500),
        },
      }),
      this.prisma.merchantActionLog.create({
        data: {
          integrationId,
          capability,
          conversationId: ctx.conversationId,
          customerRef: ctx.customerRef,
          args: args as object,
          ok: false,
          statusCode,
          durationMs,
          error: error.slice(0, 500),
        },
      }),
    ]);
  }
}

// ---------------------------------------------------------------------------
// Template filling + response shaping. Pure functions, exported for tests.
// ---------------------------------------------------------------------------

/**
 * Replace `{name}` in a path or string with a validated argument.
 *
 * `encode` is true for URLs: the value goes through `encodeURIComponent` so a
 * product id of `../../admin` or `a&b=c` can't rewrite the request. Values are
 * already schema-validated by the time they arrive, but encoding is what makes
 * that safe rather than merely likely.
 */
export function fillTemplate(template: string, args: Record<string, unknown>, encode: boolean): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = args[key];
    if (value === undefined || value === null) return '';
    const str = String(value);
    return encode ? encodeURIComponent(str) : str;
  });
}

/** Same, applied through a JSON body template. */
export function fillObjectTemplate(template: unknown, args: Record<string, unknown>): unknown {
  if (typeof template === 'string') {
    // A whole-value placeholder keeps its original type: {"quantity":"{quantity}"}
    // should send a number, not "2".
    const whole = /^\{(\w+)\}$/.exec(template);
    if (whole) return args[whole[1]];
    return fillTemplate(template, args, false);
  }
  if (Array.isArray(template)) return template.map((t) => fillObjectTemplate(t, args));
  if (template && typeof template === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template)) out[k] = fillObjectTemplate(v, args);
    return out;
  }
  return template;
}

/** Read `a.b.0.c` out of a parsed JSON payload. */
export function getPath(value: unknown, path: string | null | undefined): unknown {
  if (!path) return value;
  let current: unknown = value;
  for (const segment of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) ? current[index] : undefined;
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * Turn a merchant's response into the fields the capability promised.
 *
 * ⚠️ This is a **whitelist, and that is the point.** Only fields named in the
 * capability's `output` survive. A merchant's product row may also carry a cost
 * price, a supplier, an internal note; an order row may carry another person's
 * address. Handing the model the raw payload would put all of it one clumsy
 * question away from being read aloud to a customer.
 */
export function shapeResponse(
  payload: unknown,
  resultPath: string | null | undefined,
  responseMap: Record<string, string> | null | undefined,
  spec: CapabilitySpec,
): unknown {
  const target = getPath(payload, resultPath);

  const shapeOne = (record: unknown): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (record === null || typeof record !== 'object') return out;
    for (const field of spec.output) {
      // No map entry means "their field is called the same thing as ours".
      const source = responseMap?.[field] ?? field;
      const value = getPath(record, source);
      if (value !== undefined && value !== null) out[field] = value;
    }
    return out;
  };

  if (spec.returnsList) {
    const list = Array.isArray(target) ? target : [];
    return list.slice(0, MAX_RECORDS).map(shapeOne);
  }
  return shapeOne(target);
}

/** Read a response body, refusing anything oversized rather than buffering it. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    throw new MerchantHttpError('The website returned too much data');
  }
  const text = await res.text();
  if (text.length > maxBytes) {
    throw new MerchantHttpError('The website returned too much data');
  }
  return text;
}
