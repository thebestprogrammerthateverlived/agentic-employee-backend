import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';

import { EnvConfig } from '../../common/config/env.config';
import { PrismaService } from '../../common/services/prisma.service';
import { JwtPayload } from '../auth.service';

export interface AuthenticatedUser {
  businessId: string;
  email: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService<EnvConfig, true>,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get('JWT_SECRET', { infer: true }),
    });
  }

  async validate(payload: JwtPayload): Promise<AuthenticatedUser> {
    // Verify the business still exists (token might outlive deletion) and that
    // the token predates no password reset (tokenVersion bump = logout-everywhere).
    const business = await this.prisma.business.findUnique({
      where: { id: payload.sub },
      select: { id: true, ownerEmail: true, tokenVersion: true },
    });
    if (!business) {
      throw new UnauthorizedException('Account no longer exists');
    }
    if ((payload.ver ?? 0) !== business.tokenVersion) {
      throw new UnauthorizedException('Session expired');
    }
    return { businessId: business.id, email: business.ownerEmail };
  }
}
