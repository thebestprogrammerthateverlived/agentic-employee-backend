import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { compare, hash } from 'bcryptjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { StringValue } from 'ms';
// Prisma 7: namespace import is from the generated client, not '@prisma/client'.
import { Prisma } from '../generated/prisma/client';

import { EnvConfig } from '../common/config/env.config';
import { EmailService } from '../common/services/email.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export interface JwtPayload {
  sub: string; // userId (Phase 9.1; was businessId)
  email: string;
  ver?: number; // tokenVersion at issue time; bumped on password reset
  jti?: string; // unique token id; used for refresh-token reuse detection
  exp?: number; // populated by jsonwebtoken on verify
}

// Reset link is valid for 30 minutes. Single-use (cleared on success).
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

// ---- Forgot-password rate limits (Redis, 1-hour sliding-ish window) -------
// Both counters share the same TTL; first hit sets the window and subsequent
// hits inside the window count toward the limit. Returning { ok: true } even
// when over the limit preserves anti-enumeration: an attacker can't tell
// rate-limited from unknown-email from successful-send.
const FORGOT_PW_WINDOW_SECONDS = 60 * 60; // 1 hour
const FORGOT_PW_EMAIL_LIMIT = 5; // per email per hour
const FORGOT_PW_IP_LIMIT = 10; // per IP per hour

// ---- Login rate limits (Redis, sliding-ish window) -------------------------
const LOGIN_WINDOW_SECONDS = 15 * 60; // 15 minutes
const LOGIN_EMAIL_LIMIT = 5; // per email per 15 min
const LOGIN_IP_LIMIT = 20; // per IP per 15 min

// ---- Register rate limits (Redis, per-IP only) -----------------------------
const REGISTER_WINDOW_SECONDS = 60 * 60; // 1 hour
const REGISTER_IP_LIMIT = 3; // per IP per hour

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Mask an email for logging — keep first char + domain, redact the rest.
// "alice@example.com" -> "a***@example.com"
function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly bcryptCost = 12;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly email: EmailService,
    private readonly redis: RedisService,
  ) {}

  async register(dto: RegisterDto, ip?: string): Promise<AuthTokens & { businessId: string; userId: string }> {
    await this.checkRegisterRateLimit(ip);
    const passwordHash = await hash(dto.password, this.bcryptCost);

    try {
      // Phase 9.1: Create User → Organization → Business → OrganizationMember.
      // Business.migratedToUserId links back to the User.
      const result = await this.prisma.$transaction(async (tx) => {
        // 1. Create User
        const user = await tx.user.create({
          data: {
            email: dto.email.toLowerCase(),
            passwordHash,
            phone: dto.ownerPhone,
            firstName: dto.ownerName.split(' ')[0] || dto.ownerName,
            lastName: dto.ownerName.split(' ').slice(1).join(' ') || undefined,
          },
        });

        // 2. Create Organization
        const org = await tx.organization.create({
          data: { name: dto.businessName },
        });

        // 3. Create Business (still keep legacy fields for dual-read compatibility)
        const business = await tx.business.create({
          data: {
            organizationId: org.id,
            ownerEmail: dto.email.toLowerCase(),
            ownerPhone: dto.ownerPhone,
            ownerName: dto.ownerName,
            businessName: dto.businessName,
            passwordHash, // legacy field
            migratedToUserId: user.id,
          },
        });

        // 4. Create OrganizationMember linking user → org as OWNER
        await tx.organizationMember.create({
          data: {
            userId: user.id,
            organizationId: org.id,
            role: 'OWNER',
          },
        });

        return { user, business };
      });

      return {
        userId: result.user.id,
        businessId: result.business.id,
        ...(await this.issueTokens(
          result.user.id,
          result.user.email,
          result.user.tokenVersion,
        )),
      };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        // Unique constraint: email or phone already exists.
        throw new ConflictException(
          'An account already exists for this email or phone',
        );
      }
      throw err;
    }
  }

  async login(dto: LoginDto, ip?: string): Promise<AuthTokens & { businessId: string; userId: string }> {
    const normalizedEmail = dto.email.toLowerCase();

    await this.checkLoginRateLimit(normalizedEmail, ip);

    // Phase 9.1: Try User lookup first (new model)
    let user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true, email: true, passwordHash: true, tokenVersion: true },
    });

    // Dual-read fallback: if no User found, try legacy Business lookup and auto-migrate
    if (!user) {
      const business = await this.prisma.business.findUnique({
        where: { ownerEmail: normalizedEmail },
        select: {
          id: true,
          ownerEmail: true,
          ownerName: true,
          ownerPhone: true,
          passwordHash: true,
          tokenVersion: true,
          migratedToUserId: true,
          organizationId: true,
        },
      });

      // Always run compare to keep timing constant against email enumeration
      const ok = business
        ? await compare(dto.password, business.passwordHash)
        : await compare(dto.password, '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvali');

      if (!business || !ok) {
        throw new UnauthorizedException('Invalid credentials');
      }

      // Auto-migrate: create User and link to Business
      if (!business.migratedToUserId) {
        this.logger.log(`Auto-migrating legacy business ${business.id} to User model`);
        user = await this.prisma.$transaction(async (tx) => {
          const newUser = await tx.user.create({
            data: {
              email: business.ownerEmail,
              passwordHash: business.passwordHash,
              phone: business.ownerPhone,
              firstName: business.ownerName.split(' ')[0] || business.ownerName,
              lastName: business.ownerName.split(' ').slice(1).join(' ') || undefined,
              tokenVersion: business.tokenVersion,
            },
          });

          // Link to organization
          if (business.organizationId) {
            await tx.organizationMember.create({
              data: {
                userId: newUser.id,
                organizationId: business.organizationId,
                role: 'OWNER',
              },
            });
          }

          // Update Business to point to new User
          await tx.business.update({
            where: { id: business.id },
            data: { migratedToUserId: newUser.id },
          });

          return newUser;
        });
      } else {
        // Already migrated — just fetch the User
        user = await this.prisma.user.findUnique({
          where: { id: business.migratedToUserId },
          select: { id: true, email: true, passwordHash: true, tokenVersion: true },
        });
      }

      if (!user) {
        throw new UnauthorizedException('Invalid credentials');
      }
    } else {
      // User found — validate password
      const ok = await compare(dto.password, user.passwordHash);
      if (!ok) {
        throw new UnauthorizedException('Invalid credentials');
      }
    }

    // Resolve default business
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
      ...(await this.issueTokens(user.id, user.email, user.tokenVersion)),
    };
  }

  async refresh(refreshToken: string, ip?: string): Promise<AuthTokens> {
    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(refreshToken, {
        secret: this.config.get('JWT_REFRESH_SECRET', { infer: true }),
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Phase 9.1: payload.sub is now userId. Try User first, then Business (dual-read).
    let user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, tokenVersion: true },
    });

    // Dual-read fallback: try legacy Business lookup
    if (!user) {
      const business = await this.prisma.business.findUnique({
        where: { id: payload.sub },
        select: { id: true, ownerEmail: true, tokenVersion: true },
      });
      if (!business || (payload.ver ?? 0) !== business.tokenVersion) {
        throw new UnauthorizedException('Session expired');
      }

      // Reuse detection for legacy tokens
      if (payload.jti) {
        const nowSeconds = Math.floor(Date.now() / 1000);
        const remaining = (payload.exp ?? nowSeconds) - nowSeconds;
        const ttlSeconds = remaining > 0 ? remaining : FORGOT_PW_WINDOW_SECONDS;
        const key = `auth:used_refresh_jti:${payload.jti}`;
        const claimed = await this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
        if (claimed !== 'OK') {
          await this.prisma.business.update({
            where: { id: payload.sub },
            data: { tokenVersion: { increment: 1 } },
          });
          this.logger.warn(
            `[SECURITY] refresh-token reuse detected (legacy) — businessId=${payload.sub} jti=${payload.jti} ip=${ip ?? 'unknown'}`,
          );
          throw new UnauthorizedException('Session expired');
        }
      }

      return this.issueTokens(payload.sub, business.ownerEmail, business.tokenVersion);
    }

    // User found — validate tokenVersion
    if ((payload.ver ?? 0) !== user.tokenVersion) {
      throw new UnauthorizedException('Session expired');
    }

    // Refresh-token reuse detection for new tokens
    if (payload.jti) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const remaining = (payload.exp ?? nowSeconds) - nowSeconds;
      const ttlSeconds = remaining > 0 ? remaining : FORGOT_PW_WINDOW_SECONDS;
      const key = `auth:used_refresh_jti:${payload.jti}`;
      const claimed = await this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
      if (claimed !== 'OK') {
        // Reuse detected. Invalidate every outstanding session for this user.
        await this.prisma.user.update({
          where: { id: payload.sub },
          data: { tokenVersion: { increment: 1 } },
        });
        this.logger.warn(
          `[SECURITY] refresh-token reuse detected — userId=${payload.sub} jti=${payload.jti} ip=${ip ?? 'unknown'}; bumped tokenVersion`,
        );
        throw new UnauthorizedException('Session expired');
      }
    }

    return this.issueTokens(user.id, user.email, user.tokenVersion);
  }

  async invalidateRefreshToken(refreshToken: string): Promise<void> {
    try {
      const payload = await this.jwt.verifyAsync<JwtPayload>(refreshToken, {
        secret: this.config.get('JWT_REFRESH_SECRET', { infer: true }),
      });
      if (payload.jti) {
        const nowSeconds = Math.floor(Date.now() / 1000);
        const remaining = (payload.exp ?? nowSeconds) - nowSeconds;
        const ttlSeconds = remaining > 0 ? remaining : 3600;
        await this.redis.set(`auth:used_refresh_jti:${payload.jti}`, '1', 'EX', ttlSeconds, 'NX');
      }
    } catch {
      // Token already expired or invalid — nothing to invalidate.
    }
  }

  /**
   * Step 1 of reset: email a single-use link if the account exists. Always
   * resolves to { ok: true } regardless of whether the email matches an account
   * — never leak which emails are registered (anti-enumeration).
   *
   * Rate-limited per-email and per-IP via Redis counters. When over the limit
   * we still return { ok: true } and skip the send — an attacker probing this
   * endpoint cannot distinguish rate-limited from unknown-email from sent.
   */
  async forgotPassword(email: string, ip?: string): Promise<{ ok: true }> {
    const normalizedEmail = email.toLowerCase();

    // Rate-limit BEFORE any DB lookup — also protects against email-enumeration
    // amplification via Postgres load.
    const overLimit = await this.checkForgotPasswordRateLimit(normalizedEmail, ip);
    if (overLimit) {
      this.logger.warn(
        `[SECURITY] forgot-password rate limit hit — email=${maskEmail(normalizedEmail)} ip=${ip ?? 'unknown'}`,
      );
      return { ok: true };
    }

    // Phase 9.1: Try User lookup first (new model)
    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        passwordResetTokenHash: true,
        passwordResetExpiresAt: true,
      },
    });

    if (user) {
      // User found — check cooldown
      const now = Date.now();
      if (
        user.passwordResetTokenHash &&
        user.passwordResetExpiresAt &&
        user.passwordResetExpiresAt.getTime() > now
      ) {
        const remainingMs = user.passwordResetExpiresAt.getTime() - now;
        const remainingMin = Math.ceil(remainingMs / 60_000);
        this.logger.warn(
          `[SECURITY] cooldown_active forgot-password — email=${maskEmail(normalizedEmail)} ` +
            `ip=${ip ?? 'unknown'} — skipped, existing valid token, expires in ${remainingMin}m`,
        );
        return { ok: true };
      }

      // Generate reset token and store on User
      const token = randomBytes(32).toString('base64url');
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          passwordResetTokenHash: sha256(token),
          passwordResetExpiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
        },
      });

      const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
      const link = `${frontendUrl}/reset-password?token=${token}`;
      const displayName = user.firstName
        ? `${user.firstName}${user.lastName ? ' ' + user.lastName : ''}`
        : user.email;

      await this.email.sendMail({
        to: user.email,
        subject: 'Reset your AgentEmployee password',
        text:
          `Hi ${displayName},\n\n` +
          'We received a request to reset your AgentEmployee password. ' +
          `Open this link to choose a new one (valid for 30 minutes):\n\n${link}\n\n` +
          'If you did not request this, you can safely ignore this email — your ' +
          'password will not change.',
        html:
          `<p>Hi ${escapeHtml(displayName)},</p>` +
          '<p>We received a request to reset your AgentEmployee password. ' +
          'Click the button below to choose a new one. This link is valid for ' +
          '30 minutes.</p>' +
          `<p><a href="${link}" style="display:inline-block;padding:10px 18px;` +
          'background:#16a34a;color:#fff;border-radius:6px;text-decoration:none;' +
          `font-weight:600">Reset password</a></p>` +
          `<p style="font-size:12px;color:#666">Or paste this link into your browser:<br>${escapeHtml(link)}</p>` +
          '<p>If you did not request this, you can safely ignore this email — ' +
          'your password will not change.</p>',
      });

      this.logger.log(`Password reset link emailed to ${maskEmail(user.email)}`);
      return { ok: true };
    }

    // Dual-read fallback: try legacy Business lookup
    const business = await this.prisma.business.findUnique({
      where: { ownerEmail: normalizedEmail },
      select: {
        id: true,
        ownerEmail: true,
        ownerName: true,
        passwordResetTokenHash: true,
        passwordResetExpiresAt: true,
      },
    });

    if (!business) {
      this.logger.log(`Password reset requested for unknown email (ignored)`);
      return { ok: true };
    }

    // Check cooldown for legacy Business
    const now = Date.now();
    if (
      business.passwordResetTokenHash &&
      business.passwordResetExpiresAt &&
      business.passwordResetExpiresAt.getTime() > now
    ) {
      const remainingMs = business.passwordResetExpiresAt.getTime() - now;
      const remainingMin = Math.ceil(remainingMs / 60_000);
      this.logger.warn(
        `[SECURITY] cooldown_active forgot-password (legacy) — email=${maskEmail(normalizedEmail)} ` +
          `ip=${ip ?? 'unknown'} — skipped, existing valid token, expires in ${remainingMin}m`,
      );
      return { ok: true };
    }

    // Generate reset token and store on Business
    const token = randomBytes(32).toString('base64url');
    await this.prisma.business.update({
      where: { id: business.id },
      data: {
        passwordResetTokenHash: sha256(token),
        passwordResetExpiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      },
    });

    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const link = `${frontendUrl}/reset-password?token=${token}`;

    await this.email.sendMail({
      to: business.ownerEmail,
      subject: 'Reset your AgentEmployee password',
      text:
        `Hi ${business.ownerName},\n\n` +
        'We received a request to reset your AgentEmployee password. ' +
        `Open this link to choose a new one (valid for 30 minutes):\n\n${link}\n\n` +
        'If you did not request this, you can safely ignore this email — your ' +
        'password will not change.',
      html:
        `<p>Hi ${escapeHtml(business.ownerName)},</p>` +
        '<p>We received a request to reset your AgentEmployee password. ' +
        'Click the button below to choose a new one. This link is valid for ' +
        '30 minutes.</p>' +
        `<p><a href="${link}" style="display:inline-block;padding:10px 18px;` +
        'background:#16a34a;color:#fff;border-radius:6px;text-decoration:none;' +
        `font-weight:600">Reset password</a></p>` +
        `<p style="font-size:12px;color:#666">Or paste this link into your browser:<br>${escapeHtml(link)}</p>` +
        '<p>If you did not request this, you can safely ignore this email — ' +
        'your password will not change.</p>',
    });

    this.logger.log(`Password reset link emailed to ${maskEmail(business.ownerEmail)}`);
    return { ok: true };
  }

  /**
   * Step 2 of reset: validate the token, set the new password, clear the token,
   * and bump tokenVersion so every outstanding session is invalidated.
   */
  async resetPassword(token: string, newPassword: string): Promise<{ ok: true }> {
    const tokenHash = sha256(token);

    // Phase 9.1: Try User lookup first (new model)
    const user = await this.prisma.user.findFirst({
      where: { passwordResetTokenHash: tokenHash },
      select: { id: true, passwordResetExpiresAt: true },
    });

    if (user) {
      if (
        !user.passwordResetExpiresAt ||
        user.passwordResetExpiresAt.getTime() < Date.now()
      ) {
        throw new BadRequestException('This reset link is invalid or has expired');
      }

      const passwordHash = await hash(newPassword, this.bcryptCost);
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null,
          tokenVersion: { increment: 1 }, // invalidates all existing JWTs
        },
      });

      this.logger.log(`Password reset for user ${user.id}; sessions invalidated`);
      return { ok: true };
    }

    // Dual-read fallback: try legacy Business lookup
    const business = await this.prisma.business.findFirst({
      where: { passwordResetTokenHash: tokenHash },
      select: { id: true, passwordResetExpiresAt: true },
    });

    if (
      !business ||
      !business.passwordResetExpiresAt ||
      business.passwordResetExpiresAt.getTime() < Date.now()
    ) {
      throw new BadRequestException('This reset link is invalid or has expired');
    }

    const passwordHash = await hash(newPassword, this.bcryptCost);
    await this.prisma.business.update({
      where: { id: business.id },
      data: {
        passwordHash,
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null,
        tokenVersion: { increment: 1 }, // invalidates all existing JWTs
      },
    });

    this.logger.log(`Password reset for business ${business.id} (legacy); sessions invalidated`);
    return { ok: true };
  }

  /**
   * Returns true if either the per-email or per-IP counter is over its limit
   * for the current 1-hour window. Uses INCR + EXPIRE NX so the TTL is set
   * once per window and the window expires as a whole (not slid per request).
   */
  private async checkForgotPasswordRateLimit(
    email: string,
    ip: string | undefined,
  ): Promise<boolean> {
    let overLimit = false;

    const emailKey = `auth:forgot_pw:email:${email}`;
    const emailCount = await this.redis.incr(emailKey);
    if (emailCount === 1) {
      await this.redis.expire(emailKey, FORGOT_PW_WINDOW_SECONDS, 'NX');
    }
    if (emailCount > FORGOT_PW_EMAIL_LIMIT) {
      overLimit = true;
    }

    if (ip) {
      const ipKey = `auth:forgot_pw:ip:${ip}`;
      const ipCount = await this.redis.incr(ipKey);
      if (ipCount === 1) {
        await this.redis.expire(ipKey, FORGOT_PW_WINDOW_SECONDS, 'NX');
      }
      if (ipCount > FORGOT_PW_IP_LIMIT) {
        overLimit = true;
      }
    }

    return overLimit;
  }

  private async checkLoginRateLimit(email: string, ip: string | undefined): Promise<void> {
    const emailKey = `auth:login:email:${email}`;
    const emailCount = await this.redis.incr(emailKey);
    if (emailCount === 1) {
      await this.redis.expire(emailKey, LOGIN_WINDOW_SECONDS, 'NX');
    }
    if (emailCount > LOGIN_EMAIL_LIMIT) {
      this.logger.warn(
        `[SECURITY] login rate limit hit — email=${maskEmail(email)} ip=${ip ?? 'unknown'}`,
      );
      throw new HttpException(
        'Too many login attempts. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (ip) {
      const ipKey = `auth:login:ip:${ip}`;
      const ipCount = await this.redis.incr(ipKey);
      if (ipCount === 1) {
        await this.redis.expire(ipKey, LOGIN_WINDOW_SECONDS, 'NX');
      }
      if (ipCount > LOGIN_IP_LIMIT) {
        this.logger.warn(
          `[SECURITY] login IP rate limit hit — ip=${ip}`,
        );
        throw new HttpException(
          'Too many login attempts. Please try again later.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  private async checkRegisterRateLimit(ip: string | undefined): Promise<void> {
    if (!ip) return;
    const ipKey = `auth:register:ip:${ip}`;
    const ipCount = await this.redis.incr(ipKey);
    if (ipCount === 1) {
      await this.redis.expire(ipKey, REGISTER_WINDOW_SECONDS, 'NX');
    }
    if (ipCount > REGISTER_IP_LIMIT) {
      this.logger.warn(`[SECURITY] register rate limit hit — ip=${ip}`);
      throw new HttpException(
        'Too many registration attempts. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async issueTokens(
    userId: string,
    email: string,
    tokenVersion: number,
  ): Promise<AuthTokens> {
    // Phase 9.1: sub is now userId (was businessId).
    // Each token gets a fresh, unguessable jti. Only the refresh token's jti
    // is tracked server-side (in Redis on first use) for reuse detection;
    // including it on the access token too keeps the payload shape uniform
    // and is harmless — access tokens are short-lived and not tracked.
    const accessPayload: JwtPayload = {
      sub: userId,
      email,
      ver: tokenVersion,
      jti: randomUUID(),
    };
    const refreshPayload: JwtPayload = {
      sub: userId,
      email,
      ver: tokenVersion,
      jti: randomUUID(),
    };
    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAsync(accessPayload, {
        secret: this.config.get('JWT_SECRET', { infer: true }),
        expiresIn: this.config.get('JWT_ACCESS_TTL', { infer: true }) as StringValue,
        algorithm: 'HS256',
      }),
      this.jwt.signAsync(refreshPayload, {
        secret: this.config.get('JWT_REFRESH_SECRET', { infer: true }),
        expiresIn: this.config.get('JWT_REFRESH_TTL', { infer: true }) as StringValue,
        algorithm: 'HS256',
      }),
    ]);
    return { accessToken, refreshToken };
  }
}
