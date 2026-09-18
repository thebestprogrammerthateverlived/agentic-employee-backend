import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../generated/prisma/client';

import { EnvConfig } from '../common/config/env.config';
import { CloudinaryService } from '../common/services/cloudinary.service';
import { PrismaService } from '../common/services/prisma.service';
import { EncryptionService } from '../common/services/encryption.service';
import { InboundMessageQueue } from '../queue';
import { RefundsService } from '../refunds/refunds.service';
import { toE164 } from './phone.util';
import { TemplatesService } from './templates/templates.service';
import { TenantResolverService } from './tenant-resolver.service';
import type {
  InboundMessage,
  WebhookChange,
  WebhookEnvelope,
} from './types/webhook-payload.types';
import {
  APP_LEVEL_BUSINESS_ID,
  WebhookEventsService,
} from './webhook-events.service';
import { WhatsappSignatureGuard } from './whatsapp-signature.guard';
import { WhatsappStatusService } from './whatsapp-status.service';

interface VerifyQuery {
  'hub.mode'?: string;
  'hub.verify_token'?: string;
  'hub.challenge'?: string;
}

@Controller('webhook/whatsapp')
export class WhatsappWebhookController {
  private readonly logger = new Logger(WhatsappWebhookController.name);

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly prisma: PrismaService,
    private readonly tenantResolver: TenantResolverService,
    private readonly inboundQueue: InboundMessageQueue,
    private readonly events: WebhookEventsService,
    private readonly templates: TemplatesService,
    // Updates a Redis key per business on each inbound event so the status
    // panel can show "last received". Independent of the events feed (which
    // is the audit log) — this one is a single-shot "now-ish" stamp.
    private readonly statusService: WhatsappStatusService,
    // @Global RefundsModule means no module import — attach proof images to
    // the customer's open TRIAGING refund request when an inbound image lands.
    private readonly refunds: RefundsService,
    private readonly encryption: EncryptionService,
    // @Global() CloudinaryModule — server-side signed upload for inbound media.
    // Webhook downloads bytes from Meta then forwards to Cloudinary; falls back
    // to inline base64 data URLs when Cloudinary creds are missing in non-prod.
    private readonly cloudinary: CloudinaryService,
  ) {}

  /**
   * GET /webhook/whatsapp — Meta hub challenge during webhook setup.
   * Reference §9: echo `hub.challenge` when `hub.verify_token` matches, else 400.
   */
  @Get()
  verify(@Query() q: VerifyQuery): string {
    const expected = this.config.get('META_VERIFY_TOKEN', { infer: true });
    if (!expected) {
      throw new ServiceUnavailableException('META_VERIFY_TOKEN not configured');
    }
    if (
      q['hub.mode'] === 'subscribe' &&
      q['hub.verify_token'] === expected &&
      typeof q['hub.challenge'] === 'string'
    ) {
      return q['hub.challenge'];
    }
    // Throwing 400 here would be picked up by GlobalExceptionFilter; Meta
    // documents 400 as the correct response on failed verification.
    throw new ServiceUnavailableException('Verify token mismatch');
  }

  /**
   * POST /webhook/whatsapp — Meta delivers inbound messages here.
   * Invariants:
   *   - Signature validated upstream (WhatsappSignatureGuard, raw body)
   *   - Idempotent on `whatsappMessageId` (curveball #2)
   *   - Ack 200 within ~5s (curveball #3) — processing is queued (P3) or
   *     no-op'd inline (P2 scaffold)
   *   - Iterate all entry[].changes[].value.messages (curveball #5: batching)
   *   - Branch on phone_number_id BEFORE any tenant logic (§5.1, curveball #37)
   *   - Records each change to the per-business webhook-health feed so the
   *     dashboard can show live ingestion + signature status.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  @UseGuards(WhatsappSignatureGuard)
  async inbound(@Body() body: WebhookEnvelope): Promise<{ ok: true }> {
    if (body?.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) {
      this.logger.warn('Inbound webhook with unexpected envelope shape; ignoring');
      await this.events.record(APP_LEVEL_BUSINESS_ID, {
        eventType: 'unknown_envelope',
        signatureValid: true,
        summary: `object=${String(body?.object)}`,
      });
      return { ok: true };
    }

    for (const entry of body.entry) {
      for (const change of entry.changes ?? []) {
        await this.handleChange(entry.id, change);
      }
    }
    return { ok: true };
  }

  private async handleChange(
    wabaId: string | undefined,
    change: WebhookChange,
  ): Promise<void> {
    // ---- account-level event types -------------------------------------
    // These do not carry phone_number_id metadata and always go to the app
    // default webhook URL (Meta does not let WABA-scoped overrides handle
    // them). We bust caches and record under the app-level health feed and
    // also under the owning tenant's feed when we can resolve the WABA.
    if (change.field === 'message_template_status_update') {
      const summary = this.summarizeTemplateUpdate(change);
      await this.events.record(APP_LEVEL_BUSINESS_ID, {
        eventType: 'message_template_status_update',
        signatureValid: true,
        summary,
      });

      // Bust the per-tenant template list cache so the dashboard reflects the
      // new status on next view. WABA id arrives as entry.id.
      if (wabaId) {
        const biz = await this.prisma.business.findFirst({
          where: { whatsappWabaId: wabaId },
          select: { id: true },
        });
        if (biz) {
          await this.templates.invalidateListCache(biz.id);
          await this.events.record(biz.id, {
            eventType: 'message_template_status_update',
            signatureValid: true,
            summary,
          });
        }
      }
      return;
    }

    if (change.field === 'account_update') {
      const value = change.value as unknown as Record<string, unknown>;
      const eventName = (value?.event as string) ?? 'unknown';

      if (eventName === 'PARTNER_REMOVED') {
        const eventWabaId =
          (value?.waba_info as Record<string, unknown>)?.waba_id as
            | string
            | undefined;
        const lookupWabaId = wabaId ?? eventWabaId;
        if (lookupWabaId) {
          const biz = await this.prisma.business.findFirst({
            where: { whatsappWabaId: lookupWabaId },
            select: { id: true },
          });
          if (biz) {
            this.logger.log(
              `PARTNER_REMOVED for business=${biz.id} waba=${lookupWabaId} — auto-disconnecting`,
            );
            await this.statusService.disconnect(biz.id);
          }
        }
      }

      await this.events.record(APP_LEVEL_BUSINESS_ID, {
        eventType: `account_update:${eventName}`,
        signatureValid: true,
        summary: `event=${eventName}`,
      });
      return;
    }

    if (change.field !== 'messages') {
      await this.events.record(APP_LEVEL_BUSINESS_ID, {
        eventType: change.field,
        signatureValid: true,
        summary: 'received',
      });
      return;
    }

    // ---- messages field ------------------------------------------------
    const value = change.value;
    const phoneNumberId = value?.metadata?.phone_number_id;
    if (!phoneNumberId) return;

    const surface = await this.tenantResolver.resolve(phoneNumberId);

    if (surface.kind === 'tenant') {
      const msgs = value.messages ?? [];
      const statuses = value.statuses ?? [];
      await this.events.record(surface.businessId, {
        eventType: 'messages',
        signatureValid: true,
        summary: this.summarizeMessages(msgs, statuses.length),
      });
      // Refresh the dashboard panel's "last webhook received" stamp. Fire-and-
      // forget conceptually — but awaited here so a Redis hiccup surfaces in
      // the request logs rather than swallowed.
      await this.statusService.recordWebhook(surface.businessId);
    } else {
      await this.events.record(APP_LEVEL_BUSINESS_ID, {
        eventType: 'messages',
        signatureValid: true,
        summary: `surface=${surface.kind} pnid=${phoneNumberId}`,
      });
    }

    for (const msg of value.messages ?? []) {
      await this.handleOneMessage(surface, msg);
    }
    // Statuses (delivered/read/failed) ignored in P2; wired in P10.
  }

  private summarizeMessages(
    msgs: InboundMessage[],
    statusCount: number,
  ): string {
    const parts: string[] = [];
    if (msgs.length) {
      const types = msgs.map((m) => m.type).join(',');
      parts.push(`messages=${msgs.length} (${types})`);
    }
    if (statusCount) parts.push(`statuses=${statusCount}`);
    return parts.join(' ') || 'no payload';
  }

  private summarizeTemplateUpdate(change: WebhookChange): string {
    // Meta's payload for template status events is:
    //   value: { event, message_template_id, message_template_name, message_template_language, reason }
    // Cast via `unknown` because Meta's template-status payload has a
    // different shape than the generic messages-field WebhookChangeValue type
    // — { event, message_template_name, message_template_id, reason, ... }.
    const v = (change.value ?? {}) as unknown as Record<string, unknown>;
    const name = (v.message_template_name as string) ?? '?';
    const event = (v.event as string) ?? '?';
    const reason = v.reason as string | undefined;
    return reason ? `${name}: ${event} (${reason})` : `${name}: ${event}`;
  }

  private async handleOneMessage(
    surface: Awaited<ReturnType<TenantResolverService['resolve']>>,
    msg: InboundMessage,
  ): Promise<void> {
    // Surface gate (invariant 9 / §5.1 / curveball #37) — never trust the
    // sender 'from' as identity; route by phone_number_id first.
    if (surface.kind === 'unknown') {
      this.logger.warn(
        `Inbound for unknown phone_number_id=${surface.phoneNumberId} — ignoring`,
      );
      return;
    }
    if (surface.kind === 'control') {
      await this.inboundQueue.enqueue({
        surface: 'control',
        ownerPhone: toE164(msg.from),
        messageId: msg.id,
        whatsappMessageId: msg.id,
        messageType: msg.type,
        content: this.contentFor(msg),
      });
      return;
    }

    // Tenant surface
    const customerPhone = toE164(msg.from);
    const businessId = surface.businessId;

    // Idempotent insert (curveball #2). The unique index on
    // Message.whatsappMessageId enforces dedup; we catch P2002 and stop.
    // Identity is (business, channel, ref). On this surface the ref IS the phone,
    // so WhatsApp behaviour is unchanged — but the row now carries the channel
    // explicitly instead of the phone column implying it.
    const conversation = await this.prisma.conversation.upsert({
      where: {
        businessId_channel_customerRef: {
          businessId,
          channel: 'WHATSAPP',
          customerRef: customerPhone,
        },
      },
      create: {
        businessId,
        channel: 'WHATSAPP',
        customerRef: customerPhone,
        customerPhone,
        lastCustomerMessageAt: new Date(),
      },
      update: { lastCustomerMessageAt: new Date() },
      select: { id: true },
    });

    // Media download flow (image only for now — used by refund proof). Fetched
    // BEFORE persistence so we can stash a data URL on Message.attachments and
    // attach it to any in-progress RefundRequest.
    // Refs: developers.facebook.com/docs/whatsapp/cloud-api/reference/media
    // (lookaside.fbsbx.com URLs expire after 5 minutes — must bearer-auth GET).
    let attachments: { url: string; mime: string }[] = [];
    if (msg.type === 'image' && msg.image) {
      const uploaded = await this.downloadInboundMedia(businessId, msg.image.id);
      if (uploaded) attachments = [{ url: uploaded.url, mime: uploaded.mime }];
    }

    try {
      await this.prisma.message.create({
        data: {
          conversationId: conversation.id,
          role: 'USER',
          content: this.contentFor(msg),
          whatsappMessageId: msg.id,
          messageType: msg.type,
          attachments: attachments as object,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        this.logger.debug(`Dedup hit on whatsappMessageId=${msg.id}`);
        return;
      }
      throw err;
    }

    // Attach to an in-progress refund triage record, if any. Best-effort.
    if (attachments.length > 0) {
      try {
        const open = await this.prisma.refundRequest.findFirst({
          where: {
            businessId,
            conversationId: conversation.id,
            status: 'TRIAGING',
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });
        if (open) {
          for (const a of attachments) {
            await this.refunds.recordProofImage(open.id, a.url);
          }
        }
      } catch (err) {
        this.logger.warn(
          `Attach image to refund failed for conv=${conversation.id}: ${(err as Error).message}`,
        );
      }
    }

    // Native cart checkout (order webhook) — a discrete commercial event. Never
    // coalesce a cart with surrounding chatter: enqueue IMMEDIATELY (not
    // debounced) and carry the structured order on the job so the worker drives
    // checkout ack-first (see the order branch in inbound-message.worker). The
    // catalog-enabled gate is enforced downstream at checkout.
    if (msg.type === 'order' && msg.order) {
      await this.inboundQueue.enqueue({
        surface: 'tenant',
        businessId,
        customerPhone,
        conversationId: conversation.id,
        messageId: msg.id,
        whatsappMessageId: msg.id,
        messageType: 'order',
        content: this.contentFor(msg),
        order: {
          catalogId: msg.order.catalog_id,
          note: msg.order.text,
          items: (msg.order.product_items ?? []).map((it) => ({
            productRetailerId: it.product_retailer_id,
            quantity: it.quantity,
            itemPrice: it.item_price,
            currency: it.currency,
          })),
        },
      });
      return;
    }

    // Improvement #5 — debounce: buffer this message and (re)schedule a single
    // delayed agent job per conversation so rapid multi-message customers get
    // ONE agent turn (and one reply), not N. Dedup already happened above at
    // Message.create (unique whatsappMessageId), so the buffer never sees dupes.
    await this.inboundQueue.enqueueTenantDebounced({
      businessId,
      customerPhone,
      conversationId: conversation.id,
      messageId: msg.id,
      whatsappMessageId: msg.id,
      messageType: msg.type,
      content:
        msg.type === 'image' && attachments[0]
          ? `[image] ${msg.image?.caption ?? ''} attachment=${attachments[0].url.slice(0, 64)}…`
          : this.contentFor(msg),
    });
  }

  /**
   * Download an inbound WhatsApp media payload and persist it to Cloudinary.
   * Two-step Meta Cloud API flow (verified 2026-05-29 against
   * developers.facebook.com/docs/whatsapp/cloud-api/reference/media):
   *   1. GET https://graph.facebook.com/{ver}/{media_id} → { url, mime_type }
   *   2. GET <that url> (bearer auth required) → bytes (5-min TTL)
   *
   * Then either:
   *   - Upload to Cloudinary (production / dev with creds wired) and persist the
   *     `secureUrl` on Message.attachments JSON.
   *   - Fall back to an inline base64 data URL when CLOUDINARY_* config is
   *     missing AND NODE_ENV !== 'production' (dev convenience). Logs a single
   *     `[CLOUDINARY] missing config — falling back to data URL` warning.
   */
  private async downloadInboundMedia(
    businessId: string,
    mediaId: string,
  ): Promise<{ url: string; mime: string } | null> {
    try {
      const biz = await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { whatsappTokenEnc: true },
      });
      if (!biz?.whatsappTokenEnc) return null;
      const token = this.encryption.decrypt(biz.whatsappTokenEnc);
      const apiVer = this.config.get('META_API_VERSION', { infer: true });

      const meta = await fetch(`https://graph.facebook.com/${apiVer}/${mediaId}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!meta.ok) {
        this.logger.warn(`media meta fetch ${meta.status} for ${mediaId}`);
        return null;
      }
      const { url, mime_type } = (await meta.json()) as {
        url?: string;
        mime_type?: string;
      };
      if (!url) return null;

      const bin = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
      });
      if (!bin.ok) {
        this.logger.warn(`media bytes fetch ${bin.status} for ${mediaId}`);
        return null;
      }
      const buf = Buffer.from(await bin.arrayBuffer());
      const mime = mime_type ?? bin.headers.get('content-type') ?? 'image/jpeg';

      const env = this.config.get('NODE_ENV', { infer: true });
      if (this.cloudinary.isConfigured()) {
        try {
          const uploaded = await this.cloudinary.uploadImage(buf, mime, {
            folder: `whatsapp-smart-assist/inbound-media/${businessId}`,
          });
          return { url: uploaded.secureUrl, mime };
        } catch (err) {
          this.logger.warn(
            `[CLOUDINARY] upload failed for ${mediaId}: ${(err as Error).message}`,
          );
          if (env === 'production') return null;
          // Fall through to data URL in non-production.
        }
      } else if (env !== 'production') {
        this.logger.warn(
          '[CLOUDINARY] missing config — falling back to data URL',
        );
      } else {
        // Production with missing creds: nothing we can do — drop the attachment.
        this.logger.error(
          '[CLOUDINARY] missing config in production — dropping inbound image',
        );
        return null;
      }

      return { url: `data:${mime};base64,${buf.toString('base64')}`, mime };
    } catch (err) {
      this.logger.warn(
        `downloadInboundMedia failed for ${mediaId}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private contentFor(msg: InboundMessage): string {
    if (msg.type === 'text') return msg.text?.body ?? '';
    if (msg.type === 'interactive') {
      const i = msg.interactive;
      return (
        i?.button_reply?.title ?? i?.list_reply?.title ?? '[interactive reply]'
      );
    }
    if (msg.type === 'button') return msg.button?.text ?? '';
    if (msg.type === 'order') {
      const n = msg.order?.product_items?.length ?? 0;
      return `[order] cart with ${n} item${n === 1 ? '' : 's'}`;
    }
    return `[${msg.type}]`;
  }
}
