import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { WidgetSessionService } from './widget-session.service';

export interface WidgetConfigView {
  enabled: boolean;
  embedKey: string;
  origins: string[];
  accentColor: string | null;
  greeting: string | null;
  /** Ready-to-paste snippet — both halves, in the order they must load. */
  snippet: string;
  /** True when the seller has enabled the widget but listed nowhere to use it. */
  needsOrigins: boolean;
}

/**
 * Seller-facing widget settings.
 *
 * Note the embed key is minted lazily on first read rather than at signup: most
 * sellers will never open this page, and an unused key in every row is a
 * liability with no benefit.
 */
@Injectable()
export class WidgetConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  async get(businessId: string): Promise<WidgetConfigView> {
    let business = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        widgetEnabled: true,
        widgetEmbedKey: true,
        widgetOrigins: true,
        widgetAccentColor: true,
        widgetGreeting: true,
      },
    });

    if (!business.widgetEmbedKey) {
      business = await this.prisma.business.update({
        where: { id: businessId },
        data: { widgetEmbedKey: WidgetSessionService.newEmbedKey() },
        select: {
          widgetEnabled: true,
          widgetEmbedKey: true,
          widgetOrigins: true,
          widgetAccentColor: true,
          widgetGreeting: true,
        },
      });
    }

    const embedKey = business.widgetEmbedKey!;
    return {
      enabled: business.widgetEnabled,
      embedKey,
      origins: business.widgetOrigins,
      accentColor: business.widgetAccentColor,
      greeting: business.widgetGreeting,
      snippet: this.buildSnippet(embedKey),
      needsOrigins: business.widgetEnabled && business.widgetOrigins.length === 0,
    };
  }

  async update(
    businessId: string,
    patch: {
      enabled?: boolean;
      origins?: string[];
      accentColor?: string | null;
      greeting?: string | null;
    },
  ): Promise<WidgetConfigView> {
    const data: Record<string, unknown> = {};

    if (patch.enabled !== undefined) data.widgetEnabled = patch.enabled;
    if (patch.accentColor !== undefined) data.widgetAccentColor = patch.accentColor || null;
    if (patch.greeting !== undefined) data.widgetGreeting = patch.greeting?.trim() || null;

    if (patch.origins !== undefined) {
      // Normalise on the way in so the runtime check is a plain string compare.
      // Sellers paste all sorts of things ("shop.example.com/", "SHOP.example.com",
      // a full product URL) and every one of those should mean the same origin.
      const seen = new Set<string>();
      for (const raw of patch.origins) {
        const normalised = WidgetSessionService.normaliseOrigin(raw);
        if (!normalised) {
          throw new BadRequestException(
            `"${raw}" isn't a valid website address. Use the full address, e.g. https://yourshop.com`,
          );
        }
        seen.add(normalised);
      }
      if (seen.size > 20) {
        throw new BadRequestException('You can list up to 20 websites.');
      }
      data.widgetOrigins = [...seen];
    }

    await this.prisma.business.update({ where: { id: businessId }, data });
    return this.get(businessId);
  }

  /**
   * Replace the embed key. The old snippet stops working immediately, which is
   * the point — this is what a seller does when their key is being used
   * somewhere they don't control.
   */
  async rotateKey(businessId: string): Promise<WidgetConfigView> {
    await this.prisma.business.update({
      where: { id: businessId },
      data: { widgetEmbedKey: WidgetSessionService.newEmbedKey() },
    });
    return this.get(businessId);
  }

  /**
   * The snippet is ONE script tag, even though the widget is two pieces.
   *
   * The loader creates the iframe itself rather than the seller pasting an
   * `<iframe>`: a cross-origin iframe can't touch the host page, so all page
   * interaction (the launcher bubble now; scrolling to a product and adding to a
   * cart later) has to live in a script that runs *in* the page. Asking sellers
   * to paste one tag today and a second one later would mean re-visiting every
   * installed site, so the loader ships from the start.
   */
  private buildSnippet(embedKey: string): string {
    const apiBase = (this.config.get('PUBLIC_API_URL', { infer: true }) ?? '').replace(/\/+$/, '');
    return `<script src="${apiBase}/widget/embed.js" data-agent-key="${embedKey}" async></script>`;
  }
}
