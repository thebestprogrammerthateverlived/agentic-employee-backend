import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';

import { EnvConfig } from '../common/config/env.config';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { MetaGraphService } from './meta-graph.service';
import {
  APP_LEVEL_BUSINESS_ID,
  WebhookEventRecord,
  WebhookEventsService,
} from './webhook-events.service';

export interface WebhookHealth {
  webhookUrl: string;
  verifyTokenConfigured: boolean;
  signatureValidationEnabled: boolean;
  appId: string | null;
  graphApiVersion: string;
  subscription: {
    subscribed: boolean;
    fields: string[];
  } | null;
  lastEvent: WebhookEventRecord | null;
  recentEvents: WebhookEventRecord[];
}

export interface WebhookTestResult {
  signatureAccepted: boolean;
  responseStatus: number;
  webhookUrl: string;
  message: string;
}

@Injectable()
export class WebhookHealthService {
  private readonly logger = new Logger(WebhookHealthService.name);

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly events: WebhookEventsService,
    private readonly meta: MetaGraphService,
  ) {}

  /**
   * Build the public webhook URL for this deployment. We accept either an
   * explicit `WEBHOOK_PUBLIC_URL` env (recommended in prod), or fall back to
   * the API host derived from FRONTEND_URL's sibling (least surprising for
   * local dev). The actual displayed value is informational only — Meta
   * delivers to whatever URL is configured in the App Dashboard.
   */
  private computeWebhookUrl(): string {
    const explicit = process.env.WEBHOOK_PUBLIC_URL;
    if (explicit) return explicit.replace(/\/+$/, '') + '/webhook/whatsapp';
    // Local dev fallback: the backend runs on PORT, no public hostname.
    const port = this.config.get('PORT', { infer: true });
    return `http://localhost:${port}/webhook/whatsapp`;
  }

  async getHealth(businessId: string): Promise<WebhookHealth> {
    const webhookUrl = this.computeWebhookUrl();
    const appId = this.config.get('META_APP_ID', { infer: true }) ?? null;
    const verifyTokenConfigured = Boolean(
      this.config.get('META_VERIFY_TOKEN', { infer: true }),
    );
    const signatureValidationEnabled = Boolean(
      this.config.get('META_APP_SECRET', { infer: true }),
    );
    const graphApiVersion =
      this.config.get('META_API_VERSION', { infer: true }) ?? 'v25.0';

    const [lastTenant, recentTenant, lastApp, recentApp, subscription] =
      await Promise.all([
        this.events.getLast(businessId),
        this.events.getRecent(businessId),
        this.events.getLast(APP_LEVEL_BUSINESS_ID),
        this.events.getRecent(APP_LEVEL_BUSINESS_ID),
        this.getSubscription(businessId),
      ]);

    // Merge tenant + app-level events for visibility (template events live at
    // app-level when no per-tenant WABA mapping exists).
    const recentEvents = mergeRecent(recentTenant, recentApp).slice(0, 10);
    const lastEvent = pickMostRecent([lastTenant, lastApp]);

    return {
      webhookUrl,
      verifyTokenConfigured,
      signatureValidationEnabled,
      appId,
      graphApiVersion,
      subscription,
      lastEvent,
      recentEvents,
    };
  }

  private async getSubscription(
    businessId: string,
  ): Promise<{ subscribed: boolean; fields: string[] } | null> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { whatsappWabaId: true, whatsappTokenEnc: true },
    });
    if (!biz?.whatsappWabaId || !biz.whatsappTokenEnc) return null;

    try {
      const res = await this.meta.listSubscribedApps({
        wabaId: biz.whatsappWabaId,
        accessToken: this.encryption.decrypt(biz.whatsappTokenEnc),
      });
      const apps = res.data ?? [];
      // Meta's API confirms presence but does not return the granular field
      // list per WABA; the field set is controlled at the app level. We
      // report subscription presence + the canonical field set we expect at
      // the app.
      return {
        subscribed: apps.length > 0,
        fields: apps.length > 0 ? CANONICAL_APP_FIELDS : [],
      };
    } catch (err) {
      this.logger.warn(
        `Failed to fetch subscribed apps for ${businessId}: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
      return { subscribed: false, fields: [] };
    }
  }

  async subscribe(businessId: string): Promise<{ success: boolean }> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { whatsappWabaId: true, whatsappTokenEnc: true },
    });
    if (!biz?.whatsappWabaId || !biz.whatsappTokenEnc) {
      throw new NotFoundException(
        'WhatsApp not connected — finish Embedded Signup first',
      );
    }
    return this.meta.subscribeApp({
      wabaId: biz.whatsappWabaId,
      accessToken: this.encryption.decrypt(biz.whatsappTokenEnc),
    });
  }

  /**
   * Self-ping the webhook URL with a well-formed payload + valid signature.
   * Used to sanity-check the deploy after env changes / DNS moves.
   */
  async sendTestEvent(businessId: string): Promise<WebhookTestResult> {
    const secret = this.config.get('META_APP_SECRET', { infer: true });
    const url = this.computeWebhookUrl();

    if (!secret) {
      return {
        signatureAccepted: false,
        responseStatus: 0,
        webhookUrl: url,
        message: 'META_APP_SECRET not configured — cannot sign test event',
      };
    }

    const phoneNumberId =
      (await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { whatsappPhoneNumberId: true },
      }))?.whatsappPhoneNumberId ?? 'test-phone-number-id';

    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'test-waba-id',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '+10000000000',
                  phone_number_id: phoneNumberId,
                },
                // Empty messages array = no-op for inbound, but still records
                // a "messages received" health event.
                messages: [],
              },
            },
          ],
        },
      ],
    };

    const raw = JSON.stringify(payload);
    const signature =
      'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signature,
        },
        body: raw,
      });
      return {
        signatureAccepted: res.status === 200,
        responseStatus: res.status,
        webhookUrl: url,
        message:
          res.status === 200
            ? 'Signed test event accepted by the webhook.'
            : `Webhook returned ${res.status}. Check META_APP_SECRET and that the URL is reachable.`,
      };
    } catch (err) {
      return {
        signatureAccepted: false,
        responseStatus: 0,
        webhookUrl: url,
        message: `Failed to reach webhook URL: ${
          err instanceof Error ? err.message : 'unknown error'
        }`,
      };
    }
  }
}

// Fields we expect the app to be subscribed to (configured in the Meta App
// Dashboard, not per-WABA). Shown on the dashboard as a reference set.
const CANONICAL_APP_FIELDS = [
  'messages',
  'message_template_status_update',
  'message_template_quality_update',
  'account_update',
  'account_alerts',
];

function pickMostRecent(
  events: (WebhookEventRecord | null)[],
): WebhookEventRecord | null {
  const filtered = events.filter((e): e is WebhookEventRecord => e !== null);
  if (filtered.length === 0) return null;
  return filtered.sort((a, b) =>
    a.receivedAt < b.receivedAt ? 1 : a.receivedAt > b.receivedAt ? -1 : 0,
  )[0];
}

function mergeRecent(
  a: WebhookEventRecord[],
  b: WebhookEventRecord[],
): WebhookEventRecord[] {
  const merged = [...a, ...b];
  merged.sort((x, y) =>
    x.receivedAt < y.receivedAt ? 1 : x.receivedAt > y.receivedAt ? -1 : 0,
  );
  return merged;
}
