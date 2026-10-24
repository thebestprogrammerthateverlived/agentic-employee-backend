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
import type { WaCommand } from './slash-commands';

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

    const data = await this.sensitiveGet<{
      access_token?: string;
      token_type?: string;
      expires_in?: number;
    }>(url, 'token exchange');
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
   * Embedded Signup grants WABA-scoped permissions, without business_management.
   * Use every granular management target from debug_token instead of /me/businesses.
   * https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/manage-accounts/
   * https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/onboarding
   */
  async getEmbeddedSignupWhatsappAccounts(accessToken: string) {
    const appId = this.config.get('META_APP_ID', { infer: true });
    const appSecret = this.config.get('META_APP_SECRET', { infer: true });
    if (!appId || !appSecret) throw new ServiceUnavailableException('Meta application credentials are not configured.');
    const params = new URLSearchParams({ input_token: accessToken });
    const { data } = await this.sensitiveGet<{
      data?: { is_valid?: boolean; app_id?: string; granular_scopes?: Array<{ scope?: string; target_ids?: string[] }> };
    }>(`${this.baseUrl()}/debug_token?${params.toString()}`, 'authorization verification', `${appId}|${appSecret}`);
    if (!data?.is_valid || data.app_id !== appId) {
      throw new HttpException('This Facebook authorization is invalid or belongs to another application. Please reconnect.', 403);
    }
    const ids = [...new Set((data.granular_scopes ?? [])
      .filter(scope => scope.scope === 'whatsapp_business_management')
      .flatMap(scope => scope.target_ids ?? [])
      .filter(id => typeof id === 'string' && /^\d+$/.test(id)))];
    const accounts = [];
    for (const wabaId of ids) {
      const account = await this.sensitiveGet<{
        id?: string; name?: string; account_review_status?: string;
        owner_business_info?: { id?: string; name?: string };
      }>(`${this.baseUrl()}/${encodeURIComponent(wabaId)}?fields=id,name,account_review_status,owner_business_info`, 'WhatsApp account discovery', accessToken);
      if (account.id !== wabaId) throw new HttpException('Could not verify the shared WhatsApp account.', 502);
      accounts.push({
        wabaId, wabaName: account.name ?? wabaId,
        businessPortfolioId: account.owner_business_info?.id ?? '',
        businessPortfolioName: account.owner_business_info?.name ?? 'Unknown business portfolio',
        accountReviewStatus: account.account_review_status ?? null,
      });
    }
    return accounts;
  }

  /** Never log URLs, upstream bodies or network messages from secret-bearing calls. */
  private async sensitiveGet<T>(url: string, operation: string, accessToken?: string): Promise<T> {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET', signal: AbortSignal.timeout(20_000),
        ...(accessToken ? { headers: { Authorization: `Bearer ${accessToken}` } } : {}),
      });
      if (!res.ok) {
        // Do not read or parse an error body that may echo the request secrets.
        this.logger.error(`Meta ${operation} failed with HTTP ${res.status}`);
        throw new HttpException(`Meta ${operation} failed. Please retry or reconnect with Facebook.`, res.status >= 500 ? 502 : res.status);
      }
      return await res.json() as T;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`Meta ${operation} failed or timed out`);
      throw new ServiceUnavailableException(`Meta ${operation} could not be completed. Please try again.`);
    }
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
      'is_on_biz_app',
    ].join(',');
    const url = `${this.baseUrl()}/${encodeURIComponent(
      phoneNumberId,
    )}?fields=${fields}`;
    return this.request<MetaPhoneNumberInfo>(url, accessToken, {
      method: 'GET',
    });
  }

  /**
   * GET /{waba_id}/phone_numbers — list phone numbers linked to a WABA.
   * Used during coexistence onboarding where the FINISH event only returns
   * `waba_id` (no `phone_number_id`). The WABA will have exactly one number
   * in a coexistence setup; we take the first.
   */
  async getPhoneNumbersForWaba(
    wabaId: string,
    accessToken: string,
  ): Promise<Array<MetaPhoneNumberInfo & { id: string }>> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      wabaId,
    )}/phone_numbers?fields=id,display_phone_number,code_verification_status,status,platform_type,is_on_biz_app`;
    return this.listAll<MetaPhoneNumberInfo & { id: string }>(url, accessToken);
  }

  // Official phone onboarding endpoints (verified 2026-10-21):
  // https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/registering-phone-numbers
  // Adding/verifying a number is separate from registering it for Cloud API.
  async addPhoneNumber(
    wabaId: string,
    phone: { countryCode: string; phoneNumber: string; displayName: string },
    accessToken: string,
  ): Promise<{ id: string }> {
    const result = await this.request<{ id?: string }>(
      `${this.baseUrl()}/${encodeURIComponent(wabaId)}/phone_numbers`, accessToken,
      {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cc: phone.countryCode, phone_number: phone.phoneNumber, verified_name: phone.displayName }),
      },
    );
    if (!result?.id) throw new HttpException('Meta did not return the new phone number ID.', 502);
    return { id: result.id };
  }

  async requestPhoneNumberCode(
    phoneNumberId: string,
    codeMethod: 'SMS' | 'VOICE',
    accessToken: string,
  ): Promise<{ success: boolean }> {
    const result = await this.request<{ success?: boolean }>(
      `${this.baseUrl()}/${encodeURIComponent(phoneNumberId)}/request_code`, accessToken,
      {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code_method: codeMethod, language: 'en_US' }),
      },
    );
    return { success: result?.success === true };
  }

  async verifyPhoneNumberCode(
    phoneNumberId: string,
    code: string,
    accessToken: string,
  ): Promise<{ success: boolean }> {
    const result = await this.request<{ success?: boolean }>(
      `${this.baseUrl()}/${encodeURIComponent(phoneNumberId)}/verify_code`, accessToken,
      {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      },
    );
    return { success: result?.success === true };
  }

  /**
   * POST /{phone_number_id}/smb_app_data — trigger coexistence sync.
   * sync_type: "smb_app_state_sync" (contacts) or "history".
   * Each is callable EXACTLY ONCE per number — re-call requires offboard + re-signup.
   * Returns a request_id used to correlate async webhook responses.
   * Ref: developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users/
   */
  async triggerSmbSync(
    phoneNumberId: string,
    syncType: 'smb_app_state_sync' | 'history',
    accessToken: string,
  ): Promise<{ requestId: string }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(phoneNumberId)}/smb_app_data`;
    const data = await this.request<{ messaging_product: string; request_id: string }>(
      url,
      accessToken,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          sync_type: syncType,
        }),
      },
    );
    return { requestId: data.request_id };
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

  /**
   * Configure native slash commands + ice breakers for a phone number.
   * `POST /{phone_number_id}/conversational_automation`
   * Ref: developers.facebook.com/docs/whatsapp/cloud-api/phone-numbers/conversational-components
   */
  async setConversationalComponents(
    phoneNumberId: string,
    accessToken: string,
    config: {
      commands?: WaCommand[];
      prompts?: string[]; // ice breakers
      enableWelcomeMessage?: boolean;
    },
  ): Promise<void> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      phoneNumberId,
    )}/conversational_automation`;
    const body: Record<string, unknown> = {};
    if (config.commands) body.commands = config.commands;
    if (config.prompts) body.prompts = config.prompts;
    if (config.enableWelcomeMessage !== undefined) {
      body.enable_welcome_message = config.enableWelcomeMessage;
    }
    await this.request<{ success?: boolean }>(url, accessToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  // ---------------------------------------------------------------------------
  // Meta Commerce catalog (Track B — native WhatsApp cart). Endpoints verified
  // online 2026-07-16:
  //   - create catalog: POST /{business_id}/owned_product_catalogs {name,vertical}
  //     → { id }  (developers.facebook.com/docs/graph-api/reference/business/owned_product_catalogs)
  //   - list connected: GET  /{waba_id}/product_catalogs
  //   - connect:        POST /{waba_id}/product_catalogs {catalog_id} → {success}
  //     (developers.facebook.com/docs/graph-api/reference/whats-app-business-account/product_catalogs)
  //   - commerce cart:  POST /{phone_number_id}/whatsapp_commerce_settings?is_cart_enabled=&is_catalog_visible=
  //   - push products:  POST /{catalog_id}/items_batch {item_type:PRODUCT_ITEM,requests[]}
  //     (developers.facebook.com/docs/marketing-api/reference/product-catalog/items_batch)
  //   - read products:  GET  /{catalog_id}/products?fields=…
  // Permissions: whatsapp_business_management + catalog_management on the token.
  // NB: the token passed here must carry catalog_management — confirm the seller's
  // Business Integration token has it at go-live (Track B is verification-gated).
  // ---------------------------------------------------------------------------

  /** POST /{business_id}/owned_product_catalogs — create a Commerce catalog. */
  async createCatalog(
    businessMetaId: string,
    name: string,
    accessToken: string,
  ): Promise<{ id: string }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      businessMetaId,
    )}/owned_product_catalogs`;
    return this.request<{ id: string }>(url, accessToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, vertical: 'commerce' }),
    });
  }

  /** GET /{waba_id}/product_catalogs — catalogs already connected to a WABA. */
  async listWabaCatalogs(
    ctx: MetaGraphContext,
  ): Promise<{ data: Array<{ id: string; name?: string }> }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      ctx.wabaId,
    )}/product_catalogs?fields=id,name`;
    return this.request<{ data: Array<{ id: string; name?: string }> }>(
      url,
      ctx.accessToken,
      { method: 'GET' },
    );
  }

  /** POST /{waba_id}/product_catalogs — connect a catalog to a WABA. */
  async connectCatalogToWaba(
    ctx: MetaGraphContext,
    catalogId: string,
  ): Promise<{ success: boolean }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      ctx.wabaId,
    )}/product_catalogs`;
    return this.request<{ success: boolean }>(url, ctx.accessToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ catalog_id: catalogId }),
    });
  }

  /**
   * POST /{phone_number_id}/whatsapp_commerce_settings — enable/disable the
   * in-chat cart + catalog storefront icon. Meta takes these as QUERY params.
   */
  async setCommerceSettings(
    phoneNumberId: string,
    accessToken: string,
    opts: { isCartEnabled?: boolean; isCatalogVisible?: boolean },
  ): Promise<{ success?: boolean }> {
    const params = new URLSearchParams();
    if (opts.isCartEnabled !== undefined) {
      params.set('is_cart_enabled', String(opts.isCartEnabled));
    }
    if (opts.isCatalogVisible !== undefined) {
      params.set('is_catalog_visible', String(opts.isCatalogVisible));
    }
    const url = `${this.baseUrl()}/${encodeURIComponent(
      phoneNumberId,
    )}/whatsapp_commerce_settings?${params.toString()}`;
    return this.request<{ success?: boolean }>(url, accessToken, {
      method: 'POST',
    });
  }

  /** GET /{phone_number_id}/whatsapp_commerce_settings — read cart/catalog flags. */
  async getCommerceSettings(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<{
    data: Array<{ is_cart_enabled?: boolean; is_catalog_visible?: boolean; id?: string }>;
  }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(
      phoneNumberId,
    )}/whatsapp_commerce_settings`;
    return this.request<{
      data: Array<{ is_cart_enabled?: boolean; is_catalog_visible?: boolean; id?: string }>;
    }>(url, accessToken, { method: 'GET' });
  }

  /**
   * POST /{catalog_id}/items_batch — create/update/delete catalog products.
   * `requests[].data.id` is the retailer id (== our Product.metaRetailerId);
   * price is "<amount> <ISO-4217>" (e.g. "45000.00 NGN"). ≤5000 items/request.
   */
  async pushCatalogItems(
    catalogId: string,
    accessToken: string,
    requests: MetaItemsBatchRequest[],
  ): Promise<{ handles?: string[]; validation_status?: unknown[] }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(catalogId)}/items_batch`;
    return this.request<{ handles?: string[]; validation_status?: unknown[] }>(
      url,
      accessToken,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item_type: 'PRODUCT_ITEM', requests }),
      },
    );
  }

  /** GET /{catalog_id}/products — read catalog products (import + reconcile), paged. */
  async getCatalogProducts(
    catalogId: string,
    accessToken: string,
    opts: { after?: string; limit?: number } = {},
  ): Promise<{
    data: MetaCatalogProduct[];
    paging?: { cursors?: { after?: string }; next?: string };
  }> {
    const fields =
      'id,retailer_id,name,description,price,currency,availability,image_url,url';
    const params = new URLSearchParams({
      fields,
      limit: String(opts.limit ?? 100),
    });
    if (opts.after) params.set('after', opts.after);
    const url = `${this.baseUrl()}/${encodeURIComponent(
      catalogId,
    )}/products?${params.toString()}`;
    return this.request<{
      data: MetaCatalogProduct[];
      paging?: { cursors?: { after?: string }; next?: string };
    }>(url, accessToken, { method: 'GET' });
  }

  /**
   * GET /{catalog_id}/products filtered to specific retailer ids — a fast,
   * targeted pull (one small call) for the just-in-time price check at checkout,
   * instead of paging the whole catalog. Uses Meta's `filter` WCA expression
   * {"retailer_id":{"is_any":[…]}} (verified 2026-07-16 the products edge accepts
   * a JSON `filter`). Falls back gracefully at the caller if the filter errors.
   */
  async getCatalogProductsByRetailerIds(
    catalogId: string,
    accessToken: string,
    retailerIds: string[],
  ): Promise<{ data: MetaCatalogProduct[] }> {
    const fields =
      'id,retailer_id,name,description,price,currency,availability,image_url,url';
    const filter = JSON.stringify({ retailer_id: { is_any: retailerIds } });
    const params = new URLSearchParams({
      fields,
      filter,
      limit: String(Math.min(Math.max(retailerIds.length, 1), 100)),
    });
    const url = `${this.baseUrl()}/${encodeURIComponent(
      catalogId,
    )}/products?${params.toString()}`;
    return this.request<{ data: MetaCatalogProduct[] }>(url, accessToken, {
      method: 'GET',
    });
  }

  // ---------------------------------------------------------------------------
  // Facebook Login for Business — asset discovery
  // ---------------------------------------------------------------------------

  async getBusinessPortfolios(
    accessToken: string,
  ): Promise<Array<{ id: string; name: string }>> {
    // BISU tokens expose their client portfolio through /me, not /me/businesses.
    // https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business
    const identity = await this.request<{ id?: string; client_business_id?: string }>(
      `${this.baseUrl()}/me?fields=client_business_id`, accessToken, { method: 'GET' },
    );
    if (identity.client_business_id) {
      return [{ id: identity.client_business_id, name: identity.client_business_id }];
    }
    // Legacy user-token authorizations enumerate their portfolios explicitly.
    const url = `${this.baseUrl()}/me/businesses?fields=${encodeURIComponent('id,name')}`;
    return this.listAll<{ id: string; name: string }>(url, accessToken);
  }

  async getSharedWhatsappAccounts(
    accessToken: string,
  ): Promise<
    Array<{
      wabaId: string;
      wabaName: string;
      businessPortfolioId: string;
      businessPortfolioName: string;
      accountReviewStatus: string | null;
    }>
  > {
    const portfolios = await this.getBusinessPortfolios(accessToken);

    const results: Array<{
      wabaId: string;
      wabaName: string;
      businessPortfolioId: string;
      businessPortfolioName: string;
      accountReviewStatus: string | null;
    }> = [];
    const discoveryErrors: unknown[] = [];

    for (const portfolio of portfolios) {
      const url = `${this.baseUrl()}/${encodeURIComponent(
        portfolio.id,
      )}/owned_whatsapp_business_accounts?fields=${encodeURIComponent(
        'id,name,account_review_status',
      )}`;
      try {
        const accounts = await this.listAll<{
            id: string;
            name?: string;
            account_review_status?: string;
        }>(url, accessToken);
        for (const waba of accounts) {
          results.push({
            wabaId: waba.id,
            wabaName: waba.name ?? `WABA ${waba.id}`,
            businessPortfolioId: portfolio.id,
            businessPortfolioName: portfolio.name,
            accountReviewStatus: waba.account_review_status ?? null,
          });
        }
      } catch (err) {
        discoveryErrors.push(err);
        this.logger.warn(
          `Failed to list WABAs for portfolio ${portfolio.id}: ${(err as Error).message}`,
        );
      }
    }

    // An upstream permission or availability error does not mean the customer
    // shared no accounts. Keep usable results from other portfolios, but surface
    // the original failure when discovery could not find any usable accounts.
    if (results.length === 0 && discoveryErrors.length > 0) {
      throw discoveryErrors[0];
    }

    return results;
  }

  private async listAll<T>(initialUrl: string, accessToken: string): Promise<T[]> {
    const collection = new URL(initialUrl);
    const visited = new Set<string>();
    const rows: T[] = [];
    const ids = new Set<string>();
    let next: string | undefined = initialUrl;
    while (next) {
      const url: URL = new URL(next, collection);
      // Paging comes from an external response. Never forward credentials to a
      // different origin/edge, or reuse access tokens embedded in paging URLs.
      if (url.origin !== collection.origin || url.pathname !== collection.pathname) {
        throw new HttpException('Meta returned an invalid pagination URL.', 502);
      }
      url.searchParams.delete('access_token');
      for (const field of ['fields', 'limit']) {
        if (!url.searchParams.has(field) && collection.searchParams.has(field)) {
          url.searchParams.set(field, collection.searchParams.get(field)!);
        }
      }
      const pageUrl: string = url.toString();
      if (visited.has(pageUrl)) throw new HttpException('Meta returned a repeated pagination cursor.', 502);
      visited.add(pageUrl);
      const page: { data?: T[]; paging?: { next?: string } } = await this.request(pageUrl, accessToken, { method: 'GET' });
      for (const row of page?.data ?? []) {
        const id = (row as { id?: string }).id;
        if (id && ids.has(id)) continue;
        if (id) ids.add(id);
        rows.push(row);
      }
      next = page?.paging?.next;
    }
    return rows;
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
      res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(20_000) });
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

  // ---------------------------------------------------------------------------
  // Stage 5 — BSP migration helpers.
  // ---------------------------------------------------------------------------

  /**
   * POST /{WABA_ID}/set_solution_migration_intent — declare intent to migrate
   * a seller's WABA from another MPS partner to our platform.
   * Ref: developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/support/migrating-customers-off-solutions-via-embedded-signup/
   */
  async setSolutionMigrationIntent(
    wabaId: string,
    appId: string,
    accessToken: string,
  ): Promise<{ migrationIntentId: string }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(wabaId)}/set_solution_migration_intent`;
    const data = await this.request<{ migration_intent_id: string }>(
      url,
      accessToken,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: appId }),
      },
    );
    return { migrationIntentId: data.migration_intent_id };
  }

  /**
   * GET /{WABA_ID}/solutions — list solution partner apps attached to a WABA.
   * Used to detect MPS (Case 1) vs shared-WABA (Case 2) before migration.
   * Ref: developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/multi-partner-solutions/
   */
  async getWabaSolutions(
    wabaId: string,
    accessToken: string,
  ): Promise<{
    data: Array<{
      app: { id: string; name?: string; link?: string };
      id?: string;
    }>;
  }> {
    const url = `${this.baseUrl()}/${encodeURIComponent(wabaId)}/solutions`;
    return this.request<{
      data: Array<{
        app: { id: string; name?: string; link?: string };
        id?: string;
      }>;
    }>(url, accessToken, { method: 'GET' });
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
  is_on_biz_app?: boolean;
  throughput?: { level?: string };
}

// ---- Meta Commerce catalog item shapes (items_batch + read) ----

// Full product payload for a CREATE/UPDATE. Fields + formats verified online
// 2026-07-16 (items_batch reference). `id` is the retailer/content id.
export interface MetaCatalogItemData {
  id: string;
  title: string; // ≤100 chars
  description: string; // ≤5000 chars
  link: string; // product URL (required by Meta)
  image: Array<{ url: string; tag?: string[] }>; // ≥1 image required on CREATE
  price: string; // "<amount> <ISO-4217>", e.g. "45000.00 NGN"
  brand: string;
  availability: 'in stock' | 'out of stock' | 'available for order' | 'discontinued';
  condition: 'new' | 'refurbished' | 'used';
  sale_price?: string;
}

export interface MetaItemsBatchRequest {
  method: 'CREATE' | 'UPDATE' | 'DELETE';
  // DELETE only needs { id }; CREATE/UPDATE carry the full item data.
  data: MetaCatalogItemData | { id: string };
}

// Subset of the product node returned by GET /{catalog_id}/products.
export interface MetaCatalogProduct {
  id: string; // Meta product node id (fb id), distinct from retailer_id
  retailer_id: string;
  name?: string;
  description?: string;
  price?: string; // Meta returns a formatted string (e.g. "₦45,000.00")
  currency?: string;
  availability?: string;
  image_url?: string;
  url?: string;
}
