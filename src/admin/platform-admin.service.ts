import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';

import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { Prisma } from '../generated/prisma/client';
import { verifyTotpCode } from './totp.util';

// Short operator sessions (locked super-admin decision). No refresh token — the
// operator re-logs in with password + code when it expires.
const ADMIN_TOKEN_TTL = '2h';

// A real bcrypt hash of a random string, compared when no admin matches, so the
// login timing doesn't leak whether an email exists (user-enumeration guard).
const DUMMY_HASH = bcrypt.hashSync('platform-admin-nonexistent-account', 12);

export interface AdminTokenPayload {
  sub: string;
  isPlatformAdmin: true;
  ver: number;
}

export interface AdminIdentity {
  id: string;
  email: string;
}

/**
 * Super-admin (platform operator) auth. SEPARATE from tenant/seller auth: its own
 * PlatformAdmin table, mandatory TOTP, and a JWT carrying an `isPlatformAdmin`
 * claim. Admin tokens can't be used on tenant routes (the tenant JwtStrategy
 * loads a Business by `sub` and finds none), and tenant tokens can't be used here
 * (PlatformAdminGuard requires the claim). Provisioned only via the admin:create
 * CLI — never public signup.
 */
@Injectable()
export class PlatformAdminService {
  private readonly logger = new Logger(PlatformAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly redis: RedisService,
  ) {}

  private secret(): string {
    return this.config.get('JWT_SECRET', { infer: true });
  }

  /**
   * Brute-force / DDoS guard on the login endpoint: cap attempts per email and
   * per IP in a 15-min window (Redis counters). Belt-and-suspenders alongside
   * Cloudflare Access in front of the admin app + password + TOTP.
   */
  private async enforceLoginRate(ip: string | undefined, email: string): Promise<void> {
    const targets: Array<{ key: string; limit: number }> = [
      { key: `admin:login:rate:email:${email.toLowerCase().trim()}`, limit: 10 },
    ];
    if (ip) targets.push({ key: `admin:login:rate:ip:${ip}`, limit: 20 });
    for (const { key, limit } of targets) {
      const n = await this.redis.incr(key);
      if (n === 1) await this.redis.expire(key, 900);
      if (n > limit) {
        throw new HttpException(
          'Too many login attempts. Please wait a few minutes and try again.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  async login(
    email: string,
    password: string,
    code: string | undefined,
    ip?: string,
  ): Promise<{ accessToken: string }> {
    await this.enforceLoginRate(ip, email);

    const admin = await this.prisma.platformAdmin.findUnique({
      where: { email: email.toLowerCase().trim() },
    });

    // Always run a bcrypt compare so timing is uniform whether or not the email exists.
    const passwordOk = await bcrypt.compare(password, admin?.passwordHash ?? DUMMY_HASH);
    if (!admin || !passwordOk) {
      if (admin) await this.audit(admin.id, 'login_failed', ip, { reason: 'password' });
      throw new UnauthorizedException('Invalid credentials');
    }

    if (!admin.totpEnabled || !admin.totpSecret) {
      throw new UnauthorizedException(
        '2FA is not set up for this account — re-provision with the admin:create CLI.',
      );
    }
    if (!code || !verifyTotpCode(admin.email, admin.totpSecret, code)) {
      await this.audit(admin.id, 'login_failed', ip, { reason: 'totp' });
      throw new UnauthorizedException('Invalid authentication code');
    }

    await this.prisma.platformAdmin.update({
      where: { id: admin.id },
      data: { lastLoginAt: new Date() },
    });
    await this.audit(admin.id, 'login', ip);

    const payload: AdminTokenPayload = {
      sub: admin.id,
      isPlatformAdmin: true,
      ver: admin.tokenVersion,
    };
    const accessToken = await this.jwt.signAsync(payload, {
      secret: this.secret(),
      expiresIn: ADMIN_TOKEN_TTL,
    });
    return { accessToken };
  }

  /** Verify an admin bearer token (used by PlatformAdminGuard). Throws if invalid. */
  async verifyAccessToken(token: string): Promise<AdminIdentity> {
    let payload: AdminTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AdminTokenPayload>(token, {
        secret: this.secret(),
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired admin token');
    }
    if (!payload?.isPlatformAdmin || !payload.sub) {
      throw new UnauthorizedException('Not an admin token');
    }
    const admin = await this.prisma.platformAdmin.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, tokenVersion: true },
    });
    if (!admin || admin.tokenVersion !== payload.ver) {
      throw new UnauthorizedException('Admin session revoked');
    }
    return { id: admin.id, email: admin.email };
  }

  /** Append-only audit trail (best-effort — never blocks the request path). */
  async audit(
    adminId: string,
    action: string,
    ip?: string,
    detail?: Prisma.InputJsonValue,
  ): Promise<void> {
    try {
      await this.prisma.platformAdminAuditLog.create({
        data: { adminId, action, ip: ip ?? null, detail: detail ?? undefined },
      });
    } catch (err) {
      this.logger.warn(`audit write failed (${action}): ${(err as Error).message}`);
    }
  }

  /** Invalidate ALL outstanding tokens for this operator (bump tokenVersion). */
  async logoutEverywhere(adminId: string, ip?: string): Promise<void> {
    await this.prisma.platformAdmin.update({
      where: { id: adminId },
      data: { tokenVersion: { increment: 1 } },
    });
    await this.audit(adminId, 'logout_all', ip);
  }
}
