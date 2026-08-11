import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { PlatformAdminService, type AdminIdentity } from './platform-admin.service';

/**
 * Guards super-admin routes. Requires a valid `Bearer` admin token carrying the
 * `isPlatformAdmin` claim (verified + admin loaded + tokenVersion checked in the
 * service). Separate from the tenant JwtAuthGuard so operator and seller auth
 * never mix. Sets `req.admin` for @CurrentAdmin.
 */
@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(private readonly admins: PlatformAdminService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      admin?: AdminIdentity;
    }>();
    const header = req.headers?.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing admin token');
    }
    req.admin = await this.admins.verifyAccessToken(header.slice(7));
    return true;
  }
}
