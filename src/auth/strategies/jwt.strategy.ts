import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';

import { EnvConfig } from '../../common/config/env.config';
import { PrismaService } from '../../common/services/prisma.service';
import { JwtPayload } from '../auth.service';

export interface AuthenticatedUser {
  userId: string;
  businessId: string;
  email: string;
  ownerWhatsappVerified: boolean;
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
      algorithms: ['HS256'],
    });
  }

  async validate(payload: JwtPayload): Promise<AuthenticatedUser> {
    // Phase 9.1: payload.sub is now userId. Try User lookup first (new model),
    // then fall back to Business lookup (legacy model) for dual-read during transition.

    // 1. Try User model (new auth model)
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, tokenVersion: true },
    });

    if (user) {
      // User found — validate tokenVersion
      if ((payload.ver ?? 0) !== user.tokenVersion) {
        throw new UnauthorizedException('Session expired');
      }

      // Resolve the user's default business: first org → first business
      const membership = await this.prisma.organizationMember.findFirst({
        where: { userId: user.id },
        include: {
          organization: {
            include: {
              businesses: { take: 1, orderBy: { createdAt: 'asc' } },
            },
          },
        },
      });

      const business = membership?.organization?.businesses?.[0];
      if (!business) {
        throw new UnauthorizedException('No business associated with this account');
      }

      return {
        userId: user.id,
        businessId: business.id,
        email: user.email,
        ownerWhatsappVerified: business.ownerWhatsappVerified,
      };
    }

    // 2. Dual-read fallback: try legacy Business lookup for un-migrated accounts
    const business = await this.prisma.business.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        ownerEmail: true,
        tokenVersion: true,
        ownerWhatsappVerified: true,
      },
    });

    if (!business) {
      throw new UnauthorizedException('Account no longer exists');
    }

    if ((payload.ver ?? 0) !== business.tokenVersion) {
      throw new UnauthorizedException('Session expired');
    }

    // Legacy token: userId = businessId
    return {
      userId: payload.sub,
      businessId: business.id,
      email: business.ownerEmail,
      ownerWhatsappVerified: business.ownerWhatsappVerified,
    };
  }
}
