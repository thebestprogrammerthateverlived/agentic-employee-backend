import {
  forwardRef,
  HttpException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { RedisService } from '../common/services/redis.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';
import { WhatsappSendRetryQueue } from '../queue/whatsapp-send-retry.queue';
import {
  WhatsappPairCooldownException,
  WhatsappRateLimitedException,
} from './whatsapp-rate-limit.exceptions';
import { toE164 } from './phone.util';
import { WhatsappRecipientPolicyService } from './whatsapp-recipient-policy.service';
import type { WhatsappSendPurpose } from './whatsapp-recipient-policy.types';
import type {
  OutboundCarousel,
  OutboundCtaUrl,
  OutboundImage,
  OutboundInteractiveButtons,
  OutboundInteractiveList,
  OutboundMessage,
  OutboundTemplate,
  OutboundText,
} from './types/webhook-payload.types';

export interface SenderContext {
  phoneNumberId: string;
  token: string;
}

interface MetaSendResponse {
  messaging_product: 'whatsapp';
  contacts: { input: string; wa_id: string }[];
  messages: { id: string }[];
}

// Meta Cloud API base default: 80 messages/second per phone number; per-business
// portfolio messaging-tier limits also apply. Verified 2026-05-28 against
// developers.facebook.com/.../messaging-limits — see report. We hold a tighter
// app-level 30 msg/min/tenant cap to protect quality rating during MVP rollout.
const WA_TENANT_PER_MINUTE = 30;
const WA_PAIR_COOLDOWN_SECONDS = 6;
const WA_TENANT_WINDOW_TTL_SECONDS = 70; // > 1 minute, lets the counter expire cleanly

// Coexistence throughput cap: 20 msg/sec to stay compatible with the Business
// app. Full-migration: 80 msg/sec (Meta default). Our 30/min tenant cap is
// already tighter than both for MVP. When volume grows, add a per-second
// limiter keyed by connection mode. For now, document the constraint.
const WA_COEX_PER_SECOND = 20;
// Meta error codes that indicate a transient / server-side failure worth
// retrying the same message on. 131000 ("Something went wrong") and 131016
// ("Service temporarily unavailable") are Meta's generic transient errors;
// 1 ("API Unknown") and 2 ("API Service") are API-level temporary failures.
// Verified 2026-07-13: Meta's own guidance for 131000 is "wait and retry".
// A non-2xx here means Meta did NOT accept the message, so re-sending is safe
// (no double-delivery risk). Non-transient codes (bad recipient, re-engagement,
// template issues, etc.) fail fast without retry.
const TRANSIENT_META_ERROR_CODES = new Set([1, 2, 131000, 131016]);
const WA_SEND_MAX_ATTEMPTS = 3;
const WA_SEND_RETRY_BASE_MS = 400; // linear backoff: 400ms, 800ms between tries

interface SendRateLimitedOptions {
  ctx?: SenderContext;
  purpose?: WhatsappSendPurpose;
  businessId?: string;
  useControl?: boolean;
  // When true, do NOT enqueue a retry job — used by the retry worker itself so
  // we don't infinitely re-queue.
  skipRetryEnqueue?: boolean;
  // When true, skip the 1-msg/6s pair cooldown for THIS send. Used only for
  // legitimate multi-message transactional turns (native-cart ack → confirmation
  // card → payment link) where two quick sends to the same customer are expected
  // and correct. The 30/min per-tenant cap still applies.
  bypassPairCooldown?: boolean;
  // Connection mode for the sending number. Coexistence numbers are capped at
  // 20 msg/sec (vs 80 for full-migration) to stay compatible with the Business app.
  connectionMode?: 'COEXISTENCE' | 'FULL_MIGRATION' | null;
}

/**
 * Outbound WhatsApp send via Meta Cloud API. Handles all four MVP shapes
 * (text, interactive buttons ≤3, interactive list ≤10 rows, CTA URL) plus
 * template (for outside-24h-window in P10).
 *
 * Caller resolves credentials via getTenantContext() or getControlContext().
 * `send()` enforces recipient policy without rate limits; feature code should call
 * `sendMessageRateLimited()` instead.
 */
@Injectable()
export class WhatsappSenderService {
  private readonly logger = new Logger(WhatsappSenderService.name);

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly redis: RedisService,
    private readonly credResolver: WhatsappCredentialResolver,
    // Optional + forwardRef because QueueModule imports WhatsappModule too.
    // Worker-only contexts may have no retry queue available (we just skip enqueue).
    @Optional()
    @Inject(forwardRef(() => WhatsappSendRetryQueue))
    private readonly retryQueue: WhatsappSendRetryQueue | undefined,
    private readonly recipientPolicy: WhatsappRecipientPolicyService,
  ) {}

  async getTenantContext(businessId: string): Promise<SenderContext> {
    const creds = await this.credResolver.getCredentialsForBusiness(businessId);
    if (!creds) {
      throw new NotFoundException(
        `Business ${businessId} has no WhatsApp credentials (P2 onboarding incomplete)`,
      );
    }
    return { phoneNumberId: creds.phoneNumberId, token: creds.token };
  }

  async getTenantContextForNumber(phoneNumberId: string, businessId: string): Promise<SenderContext> {
    if (!businessId) throw new NotFoundException('Expected WhatsApp business identity is required');
    const resolved = await this.credResolver.resolveByPhoneNumberId(phoneNumberId);
    if (!resolved || resolved.businessId !== businessId) {
      throw new NotFoundException('WhatsApp sender does not belong to the expected business');
    }
    const creds = await this.credResolver.getCredentialsForPhoneNumber(phoneNumberId, businessId);
    if (!creds) {
      throw new NotFoundException(
        `Phone number ${phoneNumberId} has no WhatsApp credentials`,
      );
    }
    return { phoneNumberId: creds.phoneNumberId, token: creds.token };
  }

  getControlContext(): SenderContext {
    const phoneNumberId = this.config.get('PLATFORM_CONTROL_PHONE_NUMBER_ID', {
      infer: true,
    });
    const token = this.config.get('PLATFORM_CONTROL_TOKEN', { infer: true });
    if (!phoneNumberId || !token) {
      throw new ServiceUnavailableException(
        'Platform control number not configured (PLATFORM_CONTROL_PHONE_NUMBER_ID / PLATFORM_CONTROL_TOKEN)',
      );
    }
    return { phoneNumberId, token };
  }

  async send(
    ctx: SenderContext,
    to: string,
    msg: OutboundMessage,
    purpose?: WhatsappSendPurpose,
    expectedBusinessId?: string,
  ): Promise<{ messageId: string }> {
    const recipient = toE164(to);
    const policyContext = {
      phoneNumberId: ctx.phoneNumberId,
      to: recipient,
      messageType: msg.type,
      purpose,
    };
    await this.recipientPolicy.assertCanSend(policyContext);
    const payload = this.buildPayload(recipient, msg);

    // Local/dev escape hatch: when WHATSAPP_DEV_LOG_ONLY=true, skip the real
    // Meta Graph call and just log the outbound message. Lets the LangGraph
    // agent be exercised end-to-end without WhatsApp credentials or a verified
    // Meta app (mirrors the non-prod mock in FlutterwaveProvider). Never
    // engages unless the flag is explicitly set, so production is unaffected.
    if (process.env.WHATSAPP_DEV_LOG_ONLY === 'true') {
      const preview =
        msg.type === 'text' ? msg.body : JSON.stringify(msg).slice(0, 800);
      this.logger.log(`[WA_DEV_LOG_ONLY] → ${recipient}: ${preview}`);
      return { messageId: `dev.${Date.now()}` };
    }

    const apiVersion = this.config.get('META_API_VERSION', { infer: true });
    const url = `https://graph.facebook.com/${apiVersion}/${ctx.phoneNumberId}/messages`;
    const body = JSON.stringify(payload);

    // Retry transient Meta failures (131000 / 131016 / 5xx) with a short linear
    // backoff. Without this, a single transient blip drops the message — which
    // previously killed live checkouts mid-conversation. We retry only the send,
    // not the whole agent turn, so we don't re-run the LLM or re-send earlier
    // messages.
    for (let attempt = 1; attempt <= WA_SEND_MAX_ATTEMPTS; attempt++) {
      // Keep the expected tenant at the final boundary, including backoff. A
      // context resolved before the first attempt can become stale meanwhile.
      if (expectedBusinessId) {
        const owner = await this.credResolver.resolveByPhoneNumberId(ctx.phoneNumberId);
        if (owner?.businessId !== expectedBusinessId) {
          throw new NotFoundException('WhatsApp sender no longer belongs to the expected business');
        }
      }
      // A STOP or window expiry during backoff must stop this attempt too.
      await this.recipientPolicy.assertCanSend(policyContext);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctx.token}`,
          'Content-Type': 'application/json',
        },
        body,
      });

      if (res.ok) {
        const data = (await res.json()) as MetaSendResponse;
        const messageId = data.messages?.[0]?.id;
        if (!messageId) {
          throw new InternalServerErrorException(
            'Meta send returned no message id',
          );
        }
        if (attempt > 1) {
          this.logger.log(
            `Meta send recovered for ${recipient} on attempt ${attempt}/${WA_SEND_MAX_ATTEMPTS}`,
          );
        }
        return { messageId };
      }

      const errorBody = await res.text();
      const code = this.parseMetaErrorCode(errorBody);
      const isTransient =
        res.status >= 500 ||
        (code !== undefined && TRANSIENT_META_ERROR_CODES.has(code));

      if (!isTransient || attempt === WA_SEND_MAX_ATTEMPTS) {
        this.logger.error(
          `Meta send failed ${res.status} for ${recipient} (attempt ${attempt}/${WA_SEND_MAX_ATTEMPTS}): ${errorBody}`,
        );
        throw new HttpException(
          `Meta send failed: ${res.status}`,
          res.status >= 500 ? 502 : res.status,
        );
      }

      const delayMs = WA_SEND_RETRY_BASE_MS * attempt;
      this.logger.warn(
        `Meta send transient error ${res.status} (code=${code ?? 'n/a'}) for ${recipient} — retrying in ${delayMs}ms (attempt ${attempt}/${WA_SEND_MAX_ATTEMPTS})`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    // Unreachable: the loop either returns on success or throws on the final
    // attempt. Kept for exhaustiveness / type-safety.
    throw new InternalServerErrorException('Meta send exhausted retries');
  }

  /**
   * Show a typing indicator to the customer (the "…" bubble) AND mark their
   * message read (two blue ticks) in one call — per Meta, sending a typing
   * indicator auto-marks the message read. Auto-dismisses when we send the reply
   * or after 25s. Best-effort: never throws, never blocks the agent turn.
   * Ref: developers.facebook.com/documentation/business-messaging/whatsapp/typing-indicators
   */
  async sendTypingIndicator(ctx: SenderContext, messageId: string): Promise<void> {
    if (!messageId) return;
    if (process.env.WHATSAPP_DEV_LOG_ONLY === 'true') {
      this.logger.debug(`[WA_DEV_LOG_ONLY] typing indicator for ${messageId}`);
      return;
    }
    const apiVersion = this.config.get('META_API_VERSION', { infer: true });
    const url = `https://graph.facebook.com/${apiVersion}/${ctx.phoneNumberId}/messages`;
    try {
      await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctx.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId,
          typing_indicator: { type: 'text' },
        }),
      });
    } catch (err) {
      this.logger.debug(
        `typing indicator failed for ${messageId}: ${(err as Error).message}`,
      );
    }
  }

  /** Best-effort extraction of Meta's numeric error code from a failed response
   *  body so we can decide whether the failure is transient. */
  private parseMetaErrorCode(body: string): number | undefined {
    try {
      const parsed = JSON.parse(body) as { error?: { code?: number } };
      return parsed.error?.code;
    } catch {
      return undefined;
    }
  }

  /**
   * Rate-limited public send. Every feature path should call this, not `send()`.
   *
   * Two atomic Redis checks per call:
   *   1. Tenant cap (30 msg/minute/tenant)  — keyed by phoneNumberId + minute
   *      bucket. On overflow we enqueue a 60s-delayed BullMQ retry (3 attempts)
   *      and throw — caller can decide whether to also surface the failure.
   *   2. Pair cooldown (1 msg / 6s / (tenant, customer)) — keyed by
   *      phoneNumberId + customerPhone. On overflow we DON'T retry (almost
   *      always a duplicate-send bug); we log + re-throw so the caller can
   *      handle/skip.
   *
   * Feature flag `WHATSAPP_RATE_LIMIT_ENABLED=false` short-circuits straight
   * through to `send()`.
   */
  async sendMessageRateLimited(
    phoneNumberId: string,
    customerPhone: string,
    payload: OutboundMessage,
    opts: SendRateLimitedOptions = {},
  ): Promise<{ messageId: string } | { queued: true }> {
    const enabledRaw = this.config.get('WHATSAPP_RATE_LIMIT_ENABLED', {
      infer: true,
    });
    // Default ON; allow opt-out via env.
    const enabled = enabledRaw === undefined || enabledRaw === null ? true : !!enabledRaw;

    // Verify current ownership even when a caller retained a context. A number
    // may have been disconnected and connected to another tenant since then.
    if (opts.ctx && opts.ctx.phoneNumberId !== phoneNumberId) {
      throw new InternalServerErrorException('WhatsApp sender phoneNumberId does not match context');
    }
    let ctx: SenderContext;
    if (opts.useControl) {
      ctx = this.getControlContext();
    } else if (opts.businessId) {
      ctx = await this.getTenantContextForNumber(phoneNumberId, opts.businessId);
    } else {
      throw new InternalServerErrorException(
        'sendMessageRateLimited requires an expected business identity or useControl',
      );
    }

    if (ctx.phoneNumberId !== phoneNumberId) {
      throw new InternalServerErrorException('WhatsApp sender phoneNumberId does not match context');
    }

    const recipient = toE164(customerPhone);
    await this.recipientPolicy.assertCanSend({
      phoneNumberId,
      to: recipient,
      messageType: payload.type,
      purpose: opts.purpose,
    });

    if (!enabled) {
      return this.send(ctx, recipient, payload, opts.purpose, opts.useControl ? undefined : opts.businessId);
    }

    // (1) Per-tenant minute window.
    const minute = Math.floor(Date.now() / 60_000);
    const tenantKey = `wa:rate:tenant:${phoneNumberId}:${minute}`;
    const tenantCount = await this.redis.incr(tenantKey);
    if (tenantCount === 1) {
      // Set TTL on first increment of this window. EXPIRE … NX so a concurrent
      // INCR that already set the TTL isn't stomped on.
      await this.redis.expire(tenantKey, WA_TENANT_WINDOW_TTL_SECONDS, 'NX');
    }

    if (tenantCount > WA_TENANT_PER_MINUTE) {
      this.logger.warn(
        `[WA_RATE] tenant cap hit phoneNumberId=${phoneNumberId} count=${tenantCount}/${WA_TENANT_PER_MINUTE}`,
      );
      if (payload.type !== 'template' && !opts.skipRetryEnqueue && this.retryQueue) {
        try {
          await this.retryQueue.enqueue({
            phoneNumberId,
            businessId: opts.businessId,
            useControl: opts.useControl,
            customerPhone: recipient,
            message: payload,
            purpose: opts.purpose,
          });
          return { queued: true };
        } catch (err) {
          this.logger.error(
            `[WA_RATE] failed to enqueue retry: ${(err as Error).message}`,
          );
        }
      }
      throw new WhatsappRateLimitedException();
    }

    // (2) Pair cooldown — 1 msg / 6s / (tenant, customer). Skipped for
    // transactional multi-message turns (checkout) that legitimately send twice
    // in quick succession.
    if (!opts.bypassPairCooldown) {
      const pairKey = `wa:rate:pair:${phoneNumberId}:${recipient}`;
      const pairSet = await this.redis.set(
        pairKey,
        '1',
        'EX',
        WA_PAIR_COOLDOWN_SECONDS,
        'NX',
      );
      if (pairSet === null) {
        // Key already existed → another send to this customer in the window.
        this.logger.warn(
          `[WA_RATE] pair cooldown skip phoneNumberId=${phoneNumberId} customer=${recipient}`,
        );
        throw new WhatsappPairCooldownException();
      }
    }

    // (3) Per-second throughput cap — coexistence numbers are limited to 20 msg/sec.
    if (opts.connectionMode === 'COEXISTENCE') {
      const secKey = `wa:rate:sec:${phoneNumberId}:${Math.floor(Date.now() / 1000)}`;
      const secCount = await this.redis.incr(secKey);
      if (secCount === 1) await this.redis.expire(secKey, 3, 'NX');
      if (secCount > WA_COEX_PER_SECOND) {
        this.logger.warn(
          `[WA_RATE] coexistence per-second cap hit phoneNumberId=${phoneNumberId}`,
        );
        throw new WhatsappRateLimitedException();
      }
    }

    return this.send(ctx, recipient, payload, opts.purpose, opts.useControl ? undefined : opts.businessId);
  }

  private buildPayload(recipient: string, msg: OutboundMessage): unknown {
    const base = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipient,
    };
    switch (msg.type) {
      case 'text':
        return this.textPayload(base, msg);
      case 'image':
        return this.imagePayload(base, msg);
      case 'interactive_buttons':
        return this.buttonsPayload(base, msg);
      case 'interactive_list':
        return this.listPayload(base, msg);
      case 'cta_url':
        return this.ctaUrlPayload(base, msg);
      case 'template':
        return this.templatePayload(base, msg);
      case 'carousel':
        return this.carouselPayload(base, msg);
    }
  }

  private textPayload(base: object, msg: OutboundText): unknown {
    return {
      ...base,
      type: 'text',
      text: { body: msg.body, preview_url: msg.preview_url ?? false },
    };
  }

  private imagePayload(base: object, msg: OutboundImage): unknown {
    return {
      ...base,
      type: 'image',
      image: {
        link: msg.link,
        ...(msg.caption ? { caption: msg.caption } : {}),
      },
    };
  }

  private buttonsPayload(base: object, msg: OutboundInteractiveButtons): unknown {
    if (msg.buttons.length > 3) {
      throw new InternalServerErrorException(
        'Meta interactive_buttons: max 3 buttons (§9 reference)',
      );
    }
    for (const b of msg.buttons) {
      if (b.title.length > 20) {
        throw new InternalServerErrorException(
          `Meta interactive_buttons: title >20 chars (${b.title})`,
        );
      }
    }
    // Header precedence: an image header (product card) wins over a text header —
    // Meta permits exactly one header object per interactive message.
    const header = msg.headerImageUrl
      ? { header: { type: 'image', image: { link: msg.headerImageUrl } } }
      : msg.header
        ? { header: { type: 'text', text: msg.header } }
        : {};
    return {
      ...base,
      type: 'interactive',
      interactive: {
        type: 'button',
        ...header,
        body: { text: msg.body },
        ...(msg.footer ? { footer: { text: msg.footer } } : {}),
        action: {
          buttons: msg.buttons.map((b) => ({
            type: 'reply',
            reply: { id: b.id, title: b.title },
          })),
        },
      },
    };
  }

  private listPayload(base: object, msg: OutboundInteractiveList): unknown {
    const totalRows = msg.sections.reduce((n, s) => n + s.rows.length, 0);
    if (totalRows > 10) {
      throw new InternalServerErrorException(
        `Meta interactive_list: max 10 rows total (got ${totalRows})`,
      );
    }
    return {
      ...base,
      type: 'interactive',
      interactive: {
        type: 'list',
        ...(msg.header ? { header: { type: 'text', text: msg.header } } : {}),
        body: { text: msg.body },
        ...(msg.footer ? { footer: { text: msg.footer } } : {}),
        action: {
          button: msg.buttonText,
          sections: msg.sections.map((s) => ({
            ...(s.title ? { title: s.title } : {}),
            rows: s.rows.map((r) => ({
              id: r.id,
              title: r.title,
              ...(r.description ? { description: r.description } : {}),
            })),
          })),
        },
      },
    };
  }

  private ctaUrlPayload(base: object, msg: OutboundCtaUrl): unknown {
    return {
      ...base,
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        ...(msg.header ? { header: { type: 'text', text: msg.header } } : {}),
        body: { text: msg.body },
        ...(msg.footer ? { footer: { text: msg.footer } } : {}),
        action: {
          name: 'cta_url',
          parameters: { display_text: msg.buttonText, url: msg.url },
        },
      },
    };
  }

  private templatePayload(base: object, msg: OutboundTemplate): unknown {
    return {
      ...base,
      type: 'template',
      template: {
        name: msg.templateName,
        language: { code: msg.language },
        ...(msg.components ? { components: msg.components } : {}),
      },
    };
  }

  private carouselPayload(base: object, msg: OutboundCarousel): unknown {
    // Enforce Meta's carousel limits: 2–10 cards, each with an image header
    // (required), body text (≤160 chars), and up to 3 quick_reply buttons
    // (titles ≤20 chars). Carousel-level header/body are optional.
    if (msg.cards.length < 2) {
      throw new InternalServerErrorException(
        `Meta carousel: min 2 cards (got ${msg.cards.length})`,
      );
    }
    if (msg.cards.length > 10) {
      throw new InternalServerErrorException(
        `Meta carousel: max 10 cards (got ${msg.cards.length})`,
      );
    }
    const payload: any = {
      ...base,
      type: 'interactive',
      interactive: {
        type: 'carousel',
        action: {
          cards: msg.cards.map((card) => ({
            header: {
              type: 'image',
              image: { link: card.imageUrl },
            },
            body: { text: card.bodyText.slice(0, 160) },
            buttons: card.buttons.slice(0, 3).map((btn) => ({
              type: 'quick_reply',
              reply: { id: btn.id, title: btn.title.slice(0, 20) },
            })),
          })),
        },
      },
    };
    if (msg.headerText) {
      payload.interactive.header = { type: 'text', text: msg.headerText };
    }
    if (msg.bodyText) {
      payload.interactive.body = { text: msg.bodyText };
    }
    return payload;
  }
}
