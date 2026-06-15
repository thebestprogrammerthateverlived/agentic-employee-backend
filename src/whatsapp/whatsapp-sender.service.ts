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
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { WhatsappSendRetryQueue } from '../queue/whatsapp-send-retry.queue';
import {
  WhatsappPairCooldownException,
  WhatsappRateLimitedException,
} from './whatsapp-rate-limit.exceptions';
import { toE164 } from './phone.util';
import type {
  OutboundCtaUrl,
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

interface SendRateLimitedOptions {
  ctx?: SenderContext;
  businessId?: string;
  useControl?: boolean;
  // When true, do NOT enqueue a retry job — used by the retry worker itself so
  // we don't infinitely re-queue.
  skipRetryEnqueue?: boolean;
}

/**
 * Outbound WhatsApp send via Meta Cloud API. Handles all four MVP shapes
 * (text, interactive buttons ≤3, interactive list ≤10 rows, CTA URL) plus
 * template (for outside-24h-window in P10).
 *
 * Caller resolves credentials via getTenantContext() or getControlContext().
 * `send()` is the raw transport (no rate limits); feature code should call
 * `sendMessageRateLimited()` instead.
 */
@Injectable()
export class WhatsappSenderService {
  private readonly logger = new Logger(WhatsappSenderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly encryption: EncryptionService,
    private readonly redis: RedisService,
    // Optional + forwardRef because QueueModule imports WhatsappModule too.
    // Worker-only contexts may have no retry queue available (we just skip enqueue).
    @Optional()
    @Inject(forwardRef(() => WhatsappSendRetryQueue))
    private readonly retryQueue?: WhatsappSendRetryQueue,
  ) {}

  async getTenantContext(businessId: string): Promise<SenderContext> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { whatsappPhoneNumberId: true, whatsappTokenEnc: true },
    });
    if (!biz?.whatsappPhoneNumberId || !biz.whatsappTokenEnc) {
      throw new NotFoundException(
        `Business ${businessId} has no WhatsApp credentials (P2 onboarding incomplete)`,
      );
    }
    return {
      phoneNumberId: biz.whatsappPhoneNumberId,
      token: this.encryption.decrypt(biz.whatsappTokenEnc),
    };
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
  ): Promise<{ messageId: string }> {
    const recipient = toE164(to);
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

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      this.logger.error(
        `Meta send failed ${res.status} for ${recipient}: ${errorBody}`,
      );
      throw new HttpException(
        `Meta send failed: ${res.status}`,
        res.status >= 500 ? 502 : res.status,
      );
    }

    const data = (await res.json()) as MetaSendResponse;
    const messageId = data.messages?.[0]?.id;
    if (!messageId) {
      throw new InternalServerErrorException(
        'Meta send returned no message id',
      );
    }
    return { messageId };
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

    // Resolve credentials once — caller may pre-supply ctx so we don't double-fetch.
    let ctx: SenderContext;
    if (opts.ctx) {
      ctx = opts.ctx;
    } else if (opts.useControl) {
      ctx = this.getControlContext();
    } else if (opts.businessId) {
      ctx = await this.getTenantContext(opts.businessId);
    } else {
      throw new InternalServerErrorException(
        'sendMessageRateLimited needs either ctx, businessId, or useControl',
      );
    }

    if (!enabled) {
      return this.send(ctx, customerPhone, payload);
    }

    const recipient = toE164(customerPhone);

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
      if (!opts.skipRetryEnqueue && this.retryQueue) {
        try {
          await this.retryQueue.enqueue({
            businessId: opts.businessId,
            useControl: opts.useControl,
            customerPhone: recipient,
            message: payload,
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

    // (2) Pair cooldown — 1 msg / 6s / (tenant, customer).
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

    return this.send(ctx, recipient, payload);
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
      case 'interactive_buttons':
        return this.buttonsPayload(base, msg);
      case 'interactive_list':
        return this.listPayload(base, msg);
      case 'cta_url':
        return this.ctaUrlPayload(base, msg);
      case 'template':
        return this.templatePayload(base, msg);
    }
  }

  private textPayload(base: object, msg: OutboundText): unknown {
    return {
      ...base,
      type: 'text',
      text: { body: msg.body, preview_url: msg.preview_url ?? false },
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
    return {
      ...base,
      type: 'interactive',
      interactive: {
        type: 'button',
        ...(msg.header ? { header: { type: 'text', text: msg.header } } : {}),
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
}
