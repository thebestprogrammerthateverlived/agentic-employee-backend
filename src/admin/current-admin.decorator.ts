import { createParamDecorator, ExecutionContext } from '@nestjs/common';

import type { AdminIdentity } from './platform-admin.service';

/** Injects the authenticated operator (set on the request by PlatformAdminGuard). */
export const CurrentAdmin = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AdminIdentity => {
    return ctx.switchToHttp().getRequest<{ admin: AdminIdentity }>().admin;
  },
);
