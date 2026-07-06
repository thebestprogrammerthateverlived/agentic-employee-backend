// Wrapper around the Meta Graph API. Centralizes endpoint shape, version,
// and error normalization so every caller (Embedded Signup controller,
// templates module, status panel, etc.) reads the same client.
//
// Endpoint version policy (verified online 2026-05-28):
//   - Embedded Signup JS SDK targets Graph API v22.0; the matching REST
//     endpoints (oauth/access_token, /{phone_number_id}/register,
//     /{waba_id}/subscribed_apps, /{phone_number_id}?fields=…) all work on
//     the same version pinned in META_API_VERSION (env default v25.0).
//
// Sources:
//   - https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation/
//   - https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-3/
//   - https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/register-api
//   - https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/subscribed-apps-api
//
// Design rule: every method takes the wabaId/phoneNumberId/accessToken
// EXPLICITLY. We never read a Business row inside this service so it stays
// reusable and testable.

import {
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';

export interface MetaGraphContext {
  wabaId: string;
  accessToken: string;
}

export interface MetaTemplateComponent {
  type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
  format?: 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT';
  text?: string;
  example?: Record<string, unknown>;
  buttons?: Array<{
    type: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER' | 'COPY_CODE';
    text: string;
    url?: string;
    phone_number?: string;
    example?: string[];
  }>;
}

export interface MetaTemplate {
  id?: string;
  name: string;
  status?:
    | 'APPROVED'
    | 'IN_REVIEW'
    | 'PENDING'
    | 'REJECTED'
    | 'PAUSED'
    | 'DISABLED'
    | 'PENDING_DELETION';
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  language: string;
  components: MetaTemplateComponent[];
  quality_score?: { score?: string; reasons?: string[] };
  rejected_reason?: string;
}

export interface MetaSubscribedApp {
  whatsapp_business_api_data?: {
    id?: string;
    name?: string;
    link?: string;
  };
  override_callback_uri?: string;
  // Meta's actual /subscribed_apps response shape is sparse — the field list
  // for each subscription is on the app, not the WABA. We surface the call
  // for "is the app subscribed at all" and return the raw payload for inspection.
  [k: string]: unknown;
}

export interface MetaCreateTemplateResponse {
  id: string;
  status: string;
  category?: string;
}

@Injectable()
export class MetaGraphService {
  private readonly logger = new Logger(MetaGraphService.name);

  // NOTE: this service deliberately does NOT take EncryptionService. Callers
  // (templates, webhook-health, status, embedded-signup) resolve and decrypt
  // the per-tenant access token BEFORE calling here, then pass it in as
  // `ctx.accessToken`. Keeps this service stateless + easy to test.
  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  private apiVersion(): string {
    return this.config.get('META_API_VERSION', { infer: true }) ?? 'v25.0';
  }

  private baseUrl(): string {
    return `https://graph.facebook.com/${this.apiVersion()}`;
  }

  /**
   * GET /{waba_id}/message_templates — list message templates for a WABA.
   * Reference: developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/template-api
   */
  async listMessageTemplates(
    ctx: MetaGraphContext,
    opts: { fields?: string[]; limit?: number } = {},
  ): Promise<{ data: MetaTemplate[]; paging?: unknown }> {
    const fields =
      opts.fields?.join(',') ??
      'id,name,status,category,language,components,quality_score,rejected_reason';
    const limit = opts.limit ?? 100;
    const url = `${this.baseUrl()}/${encodeURIComponent(
      ctx.wabaId,
    )}/message_templates?fields=${encodeURIComponent(fields)}&limit=${limit}`;
    return this.request<{ data: MetaTemplate[]; paging?: unknown }>(
      url,
      ctx.accessToken,
      { method: 'GET' },
    );
  }

  /**
   * POST /{waba_id}/message_templates — submit a new template for review.
   * Returns Meta's { id, status, category } on success.
   */
  async createMessageTemplate(
    ctx: MetaGraphContext,
    body: {
      name: string;
      category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
      language: string;
      components: MetaTemplateComponent[];
      allow_category_change?: boolean;
    },
  ): Promise<MetaCreateTemplateResponse> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      ctx.wabaId,
    )}/message_templates`;
    return this.request<MetaCreateTemplateResponse>(url, ctx.accessToken, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * DELETE /{waba_id}/message_templates?name={name} — delete a template by name.
   * Per Meta, this marks the template `PENDING_DELETION` first and removes it
   * after a quiescence window; the caller should treat it as success on 200.
   */
  async deleteMessageTemplate(
    ctx: MetaGraphContext,
    name: string,
  ): Promise<{ success: boolean }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      ctx.wabaId,
    )}/message_templates?name=${encodeURIComponent(name)}`;
    return this.request<{ success: boolean }>(url, ctx.accessToken, {
      method: 'DELETE',
    });
  }

  /**
   * GET /{waba_id}/subscribed_apps — list apps subscribed to this WABA.
   * Used by the webhook-health page to confirm our app is wired.
   */
  async listSubscribedApps(
    ctx: MetaGraphContext,
  ): Promise<{ data: MetaSubscribedApp[] }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      ctx.wabaId,
    )}/subscribed_apps`;
    return this.request<{ data: MetaSubscribedApp[] }>(url, ctx.accessToken, {
      method: 'GET',
    });
  }

  /**
   * POST /{waba_id}/subscribed_apps — subscribe our app to webhooks for a WABA.
   * Per Meta, no body is required when subscribing the app that owns the
   * caller's token. `override_callback_uri` + `verify_token` are only needed
   * when overriding the default app webhook URL per WABA.
   */
  async subscribeApp(
    ctx: MetaGraphContext,
    opts: { overrideCallbackUri?: string; verifyToken?: string } = {},
  ): Promise<{ success: boolean }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      ctx.wabaId,
    )}/subscribed_apps`;
    const body: Record<string, string> = {};
    if (opts.overrideCallbackUri) body.override_callback_uri = opts.overrideCallbackUri;
    if (opts.verifyToken) body.verify_token = opts.verifyToken;
    return this.request<{ success: boolean }>(url, ctx.accessToken, {
      method: 'POST',
      body: Object.keys(body).length ? JSON.stringify(body) : undefined,
      headers: Object.keys(body).length
        ? { 'Content-Type': 'application/json' }
        : undefined,
    });
  }

  // ---------------------------------------------------------------------------
  // Embedded Signup — token exchange, register phone, fetch live info.
  // These do NOT use the per-tenant `request` helper because:
  //   - exchangeCodeForToken auths with app_id/app_secret, not a Bearer token.
  //   - registerPhoneNumber / getPhoneNumberInfo target a phone_number_id, not
  //     a wabaId, so the existing MetaGraphContext shape (which carries
  //     wabaId) doesn't fit cleanly. Keeping these separate is clearer than
  //     overloading MetaGraphContext.
  // ---------------------------------------------------------------------------

  /**
   * Exchange the short-lived `code` returned by the Embedded Signup callback
   * for a long-lived Business Integration System User access token. The code
   * has a 30-second TTL per Meta — call this immediately on receipt.
   *
   * `GET /v{version}/oauth/access_token?client_id&client_secret&code`
   */
  async exchangeCodeForToken(code: string): Promise<{
    accessToken: string;
    tokenType: string;
    expiresIn?: number;
  }> {
    const appId = this.config.get('META_APP_ID', { infer: true });
    const appSecret = this.config.get('META_APP_SECRET', { infer: true });
    if (!appId || !appSecret) {
      throw new ServiceUnavailableException(
        'META_APP_ID / META_APP_SECRET not configured',
      );
    }

    const params = new URLSearchParams({
      client_id: appId,
      client_secret: appSecret,
      code,
    });
    const url = `${this.baseUrl()}/oauth/access_token?${params.toString()}`;

    let res: Response;
    try {
      res = await fetch(url, { method: 'GET' });
    } catch (err) {
      this.logger.error(
        `Meta oauth/access_token network error: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        "Couldn't reach WhatsApp (Meta) — please check your internet connection and try again.",
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      this.logger.error(`Meta oauth/access_token ${res.status}: ${text}`);
      throw new HttpException(
        this.parseMetaError(text) ?? `Meta token exchange failed: ${res.status}`,
        res.status >= 500 ? 502 : res.status,
      );
    }
    const data = (await res.json()) as {
      access_token?: string;
      token_type?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new HttpException(
        'Meta oauth response missing access_token',
        502,
      );
    }
    return {
      accessToken: data.access_token,
      tokenType: data.token_type ?? 'bearer',
      expiresIn: data.expires_in,
    };
  }

  /**
   * Register a phone number with the chosen 6-digit two-factor PIN. Required
   * once per phone number before it can send/receive on Cloud API.
   * `POST /{phone_number_id}/register`
   */
  async registerPhoneNumber(
    phoneNumberId: string,
    pin: string,
    accessToken: string,
  ): Promise<void> {
    const url = `${this.baseUrl()}/${encodeURIComponent(phoneNumberId)}/register`;
    const data = await this.request<{ success?: boolean }>(url, accessToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
    });
    if (data?.success !== true) {
      throw new HttpException(
        `Phone number register did not return success: ${JSON.stringify(data)}`,
        502,
      );
    }
  }

  /**
   * Live phone-number metadata for the status panel. Returns only the fields
   * the dashboard actually shows.
   * `GET /{phone_number_id}?fields=…`
   */
  async getPhoneNumberInfo(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<MetaPhoneNumberInfo> {
    const fields = [
      'display_phone_number',
      'verified_name',
      'quality_rating',
      'code_verification_status',
      'status',
      'throughput',
      'platform_type',
    ].join(',');
    const url = `${this.baseUrl()}/${encodeURIComponent(
      phoneNumberId,
    )}?fields=${fields}`;
    return this.request<MetaPhoneNumberInfo>(url, accessToken, {
      method: 'GET',
    });
  }

  /**
   * DELETE /{waba_id}/subscribed_apps — opposite of subscribeApp. Used on
   * tenant disconnect so Meta stops sending us inbound events.
   */
  async unsubscribeApp(ctx: MetaGraphContext): Promise<{ success: boolean }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      ctx.wabaId,
    )}/subscribed_apps`;
    try {
      return await this.request<{ success: boolean }>(url, ctx.accessToken, {
        method: 'DELETE',
      });
    } catch (err) {
      // Tolerate failure on unsubscribe — we still want to clear our local
      // DB so the tenant isn't stuck half-connected. The caller logs.
      this.logger.warn(
        `WABA unsubscribe failed: ${(err as Error).message}`,
      );
      return { success: false };
    }
  }

  private async request<T>(
    url: string,
    accessToken: string,
    init: RequestInit,
  ): Promise<T> {
    if (!accessToken) {
      throw new ServiceUnavailableException(
        'Meta access token missing — tenant has not completed WhatsApp onboarding',
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      ...((init.headers as Record<string, string>) ?? {}),
    };

    let res: Response;
    try {
      res = await fetch(url, { ...init, headers });
    } catch (err) {
      // Transport-level failure (DNS / timeout / dropped connection — e.g. an
      // unstable network). `fetch` throws a generic TypeError("fetch failed");
      // translate it into something the dashboard can show.
      this.logger.error(
        `Meta Graph ${init.method} ${url} network error: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        "Couldn't reach WhatsApp (Meta) — please check your internet connection and try again.",
      );
    }

    if (!res.ok) {
      const errorBody = await res.text().catch(() => '');
      this.logger.error(`Meta Graph ${init.method} ${url} → ${res.status}: ${errorBody}`);
      // Meta uses 400 for validation, 401/403 for auth/permission; surface as-is
      // up to 4xx, and as 502 (bad gateway) for 5xx so the client doesn't think
      // their request was malformed when Meta is down.
      throw new HttpException(
        this.parseMetaError(errorBody) ?? `Meta Graph error: ${res.status}`,
        res.status >= 500 ? 502 : res.status,
      );
    }

    if (res.status === 204) return undefined as T;
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('application/json')) return undefined as T;
    return res.json() as Promise<T>;
  }

  private parseMetaError(body: string): string | null {
    try {
      const parsed = JSON.parse(body) as {
        error?: {
          message?: string;
          type?: string;
          code?: number;
          // Meta's human-readable, end-user-facing fields — far clearer than
          // the generic `message` (e.g. "Invalid parameter"). Prefer them.
          error_user_title?: string;
          error_user_msg?: string;
        };
      };
      const e = parsed.error;
      if (!e) return null;
      if (e.error_user_msg) {
        return e.error_user_title
          ? `${e.error_user_title}: ${e.error_user_msg}`
          : e.error_user_msg;
      }
      if (e.message) return e.message;
    } catch {
      // not JSON; fall through
    }
    return null;
  }
}

export interface MetaPhoneNumberInfo {
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN' | string;
  code_verification_status?: string;
  status?: string;
  platform_type?: string;
  throughput?: { level?: string };
}
