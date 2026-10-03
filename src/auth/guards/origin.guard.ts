import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyRequest } from 'fastify';

import { EnvConfig } from '../../common/config/env.config';

/**
 * CSRF defence for cookie-authenticated endpoints (/auth/refresh, /auth/logout).
 *
 * The refresh token rides in an httpOnly cookie the browser sends automatically,
 * so those endpoints need CSRF protection. SameSite already blocks most cross-
 * site sends; this adds an Origin/Referer allowlist check as defence-in-depth
 * (OWASP-recommended). All other APIs use the Authorization header instead of a
 * cookie, so they are inherently CSRF-safe and don't need this guard.
 */
@Injectable()
export class OriginGuard implements CanActivate {
  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const allowed = new Set<string>();
    allowed.add(
      new URL(this.config.get('FRONTEND_URL', { infer: true })).origin,
    );
    const adminUrl = this.config.get('ADMIN_FRONTEND_URL', { infer: true });
    if (adminUrl) allowed.add(new URL(adminUrl).origin);

    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const source = origin ?? (referer ? safeOrigin(referer) : undefined);

    if (!source || !allowed.has(source)) {
      throw new ForbiddenException('Cross-origin request rejected');
    }
    return true;
  }
}

function safeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}
