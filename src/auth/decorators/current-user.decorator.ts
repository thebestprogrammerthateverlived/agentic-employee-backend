import { ExecutionContext, createParamDecorator } from '@nestjs/common';

import { AuthenticatedUser } from '../strategies/jwt.strategy';

export const CurrentUser = createParamDecorator(
  (data: keyof AuthenticatedUser | undefined, ctx: ExecutionContext) => {
    const req = ctx.switchToHttp().getRequest<{ user: AuthenticatedUser }>();
    const user = req.user;
    return data ? user[data] : user;
  },
);
