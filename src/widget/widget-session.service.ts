import { ForbiddenException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'node:crypto';

import type { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import {
  EMBED_KEY_PREFIX,
  SESSION_TTL_SECONDS,
  VISITOR_ID_PREFIX,
} from './widget.constants';

/** What a verified session token proves. */
export interface WidgetSessionClaims {
  businessId: string;
  visitorId: string;
  /** The origin the session was opened from; every later request must match. */
  origin: string;
}

interface SessionTokenPayload {
  sub: string; // visitorId
  bid: string; // businessId
  org: string; // origin
  typ: 'widget';
}

/**
 * Issues and verifies widget sessions, and owns the origin allowlist.
 *
 * **Where the security actually lives.** The embed key in the snippet is public
 * — it's in the page source of every site that installs the widget, so it can be
 * copied in seconds. It therefore authorises nothing by itself. The real gate is
 * the seller's origin allowlist: a session is only ever issued to a browser
 * whose `Origin` the seller has listed. Someone who lifts the key and calls us
 * from their own page gets a 403, and the seller's AI budget is untouched.
 *
 * `Origin` is set by the browser and cannot be forged by page JavaScript, which
 * is what makes it usable here. It is absent or spoofable from a non-browser
 * client (curl), and that is fine: the widget's whole purpose is to be called
 * from browsers, and a scripted attacker who forges an Origin still has to get
 * past the per-visitor and per-business rate limits.
 *
 * ⚠️ **`openSession` must be called by the LOADER SCRIPT, never by the chat
 * iframe.** The loader runs in the merchant's page, so the browser stamps the
 * merchant's origin on its request and the allowlist means something. The iframe
 * is served from our own domain, so a request from it carries *our* origin — if
 * the frame opened its own session the check would compare our domain against
 * the seller's list and the allowlist would be decoration. The loader opens the
 * session and hands the token to the frame over postMessage.
 */
@Injectable()
export class WidgetSessionService {
  private readonly logger = new Logger(WidgetSessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  /** A fresh public embed key. Minted lazily the first time a seller asks for one. */
  static newEmbedKey(): string {
    return `${EMBED_KEY_PREFIX}${randomBytes(16).toString('hex')}`;
  }

  static newVisitorId(): string {
    return `${VISITOR_ID_PREFIX}${randomBytes(12).toString('hex')}`;
  }

  /**
   * Reduce an Origin header (or a seller-typed URL) to a comparable
   * `scheme://host[:port]`. Anything unparseable returns null rather than
   * throwing, so a malformed header is a clean 403 instead of a 500.
   *
   * Note this deliberately drops path, query and trailing slash: sellers type
   * "https://shop.example.com/" and browsers send "https://shop.example.com".
   */
  static normaliseOrigin(value: string | undefined | null): string | null {
    if (!value) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'null') return null;
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return url.port ? `${url.protocol}//${url.hostname}:${url.port}` : `${url.protocol}//${url.hostname}`;
    } catch {
      return null;
    }
  }

  /**
   * Open a session for a visitor on a merchant page.
   *
   * Throws 403 for every failure mode — unknown key, widget switched off, store
   * not live, origin not allowlisted — and deliberately does NOT say which. A
   * distinguishable error would let anyone with a stolen key enumerate which
   * sellers exist and which origins they've allowed.
   */
  async openSession(params: {
    embedKey: string;
    origin: string | undefined;
    requestedVisitorId?: string;
  }): Promise<{
    sessionToken: string;
    visitorId: string;
    expiresIn: number;
    business: { name: string; greeting: string; accentColor: string | null };
  }> {
    const origin = WidgetSessionService.normaliseOrigin(params.origin);
    if (!origin) throw new ForbiddenException('Widget is not available on this site');

    const business = await this.prisma.business.findUnique({
      where: { widgetEmbedKey: params.embedKey },
      select: {
        id: true,
        businessName: true,
        isLive: true,
        widgetEnabled: true,
        widgetOrigins: true,
        widgetGreeting: true,
        widgetAccentColor: true,
        aiGreeting: true,
      },
    });

    if (!business || !business.widgetEnabled || !business.isLive) {
      this.logger.debug(`[widget] session refused for key=${params.embedKey.slice(0, 12)}… origin=${origin}`);
      throw new ForbiddenException('Widget is not available on this site');
    }

    const allowed = business.widgetOrigins
      .map((o) => WidgetSessionService.normaliseOrigin(o))
      .filter((o): o is string => !!o);
    if (!allowed.includes(origin)) {
      this.logger.warn(
        `[widget ${business.id}] blocked origin ${origin} (allowed: ${allowed.join(', ') || 'none'})`,
      );
      throw new ForbiddenException('Widget is not available on this site');
    }

    // Reuse the visitor id the browser already has so a returning visitor keeps
    // their conversation. Validate the shape — it becomes a Redis key and a
    // `customerRef`, so it must not be attacker-chosen free text.
    const visitorId = WidgetSessionService.isValidVisitorId(params.requestedVisitorId)
      ? params.requestedVisitorId!
      : WidgetSessionService.newVisitorId();

    const payload: SessionTokenPayload = {
      sub: visitorId,
      bid: business.id,
      org: origin,
      typ: 'widget',
    };
    const sessionToken = await this.jwt.signAsync(payload, {
      secret: this.config.get('JWT_SECRET', { infer: true }),
      expiresIn: SESSION_TTL_SECONDS,
    });

    return {
      sessionToken,
      visitorId,
      expiresIn: SESSION_TTL_SECONDS,
      business: {
        name: business.businessName,
        greeting:
          business.widgetGreeting?.trim() ||
          business.aiGreeting?.trim() ||
          `Hi! 👋 Ask me anything about ${business.businessName}.`,
        accentColor: business.widgetAccentColor,
      },
    };
  }

  /** Verify a bearer session token and confirm it's being used from its own origin. */
  async verify(bearer: string | undefined, origin: string | undefined): Promise<WidgetSessionClaims> {
    const token = bearer?.startsWith('Bearer ') ? bearer.slice(7).trim() : null;
    if (!token) throw new UnauthorizedException('Missing widget session');

    let payload: SessionTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<SessionTokenPayload>(token, {
        secret: this.config.get('JWT_SECRET', { infer: true }),
      });
    } catch (err) {
      // Log the real reason. A widget session failing to verify is otherwise
      // indistinguishable from an ordinary expiry, and the visitor sees the same
      // message either way — so without this a misconfiguration looks like
      // normal traffic.
      this.logger.warn(
        `[widget] session token rejected: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new UnauthorizedException('Widget session expired');
    }
    if (payload.typ !== 'widget') throw new UnauthorizedException('Widget session expired');

    // A seller token and a widget token are signed with the same secret, so the
    // `typ` check above is what stops one being used as the other.
    //
    // Origin here is a *sanity* check, not the gate — the gate already ran when
    // the session was opened. Two origins are legitimate:
    //   - the merchant's own site, when the loader script calls us directly;
    //   - OUR frontend, because the chat itself is an iframe served from our
    //     domain, and a request it makes carries our origin, not the merchant's.
    // That second case is why this cannot be a strict `=== payload.org`: the
    // frame would fail every time.
    const current = WidgetSessionService.normaliseOrigin(origin);
    const ourFrame = WidgetSessionService.normaliseOrigin(
      this.config.get('FRONTEND_URL', { infer: true }),
    );
    if (current && current !== payload.org && current !== ourFrame) {
      throw new ForbiddenException('Widget is not available on this site');
    }

    return { businessId: payload.bid, visitorId: payload.sub, origin: payload.org };
  }

  private static isValidVisitorId(value: string | undefined): boolean {
    return !!value && /^vis_[a-f0-9]{24}$/.test(value);
  }
}
