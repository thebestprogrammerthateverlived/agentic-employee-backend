import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { compare, hash } from 'bcryptjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
  sub: string; // businessId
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

  async register(dto: RegisterDto): Promise<AuthTokens & { businessId: string }> {
    const passwordHash = await hash(dto.password, this.bcryptCost);

    try {
      // §1/§7: one Organization per Business at register; forward-compat for
      // multi-business organisations in Phase 2.
      const business = await this.prisma.$transaction(async (tx) => {
        const org = await tx.organization.create({
          data: { name: dto.businessName },
        });
        return tx.business.create({
          data: {
            organizationId: org.id,
            ownerEmail: dto.email.toLowerCase(),
            ownerPhone: dto.ownerPhone,
            ownerName: dto.ownerName,
            businessName: dto.businessName,
            passwordHash,
          },
        });
      });

      return {
        businessId: business.id,
        ...(await this.issueTokens(
          business.id,
          business.ownerEmail,
          business.tokenVersion,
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

  async login(dto: LoginDto): Promise<AuthTokens & { businessId: string }> {
    const business = await this.prisma.business.findUnique({
      where: { ownerEmail: dto.email.toLowerCase() },
      select: { id: true, ownerEmail: true, passwordHash: true, tokenVersion: true },
    });

    // Always run compare to keep timing constant against email enumeration.
    const ok = business
      ? await compare(dto.password, business.passwordHash)
      : await compare(dto.password, '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvali');

    if (!business || !ok) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return {
      businessId: business.id,
      ...(await this.issueTokens(
        business.id,
        business.ownerEmail,
        business.tokenVersion,
      )),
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

    // Reject refresh tokens minted before a password reset (logout-everywhere).
    const business = await this.prisma.business.findUnique({
      where: { id: payload.sub },
      select: { ownerEmail: true, tokenVersion: true },
    });
    if (!business || (payload.ver ?? 0) !== business.tokenVersion) {
      throw new UnauthorizedException('Session expired');
    }

    // Refresh-token reuse detection. Rotation already issues a fresh refresh
    // token on every /auth/refresh; if the *same* (still-valid by JWT) token
    // is presented twice, that means either (a) an attacker captured an old
    // token and is replaying it, or (b) the legitimate client lost the new
    // one in transit. We can't tell those apart safely, so we treat any reuse
    // as compromise: bump tokenVersion (logout-everywhere — same mechanic as
    // password reset) and force the user to log in again on every device.
    //
    // Tokens minted before this change have no `jti` — skip detection for
    // them so deploying this doesn't kick all current users.
    if (payload.jti) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const remaining = (payload.exp ?? nowSeconds) - nowSeconds;
      // Clamp to a positive TTL; if exp is in the past, JWT verify would have
      // already failed, but be defensive.
      const ttlSeconds = remaining > 0 ? remaining : FORGOT_PW_WINDOW_SECONDS;
      const key = `auth:used_refresh_jti:${payload.jti}`;
      // Atomic claim: succeeds only if this jti has not been seen yet.
      const claimed = await this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
      if (claimed !== 'OK') {
        // Reuse detected. Invalidate every outstanding session for this user.
        await this.prisma.business.update({
          where: { id: payload.sub },
          data: { tokenVersion: { increment: 1 } },
        });
        this.logger.warn(
          `[SECURITY] refresh-token reuse detected — businessId=${payload.sub} jti=${payload.jti} ip=${ip ?? 'unknown'}; bumped tokenVersion`,
        );
        throw new UnauthorizedException('Session expired');
      }
    }

    return this.issueTokens(payload.sub, business.ownerEmail, business.tokenVersion);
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

    // Per-email request-side cooldown: if a still-valid reset token already
    // exists, do NOT mint a new one and do NOT send a new email. Without this,
    // the second click within the 30-minute window invalidates the first email's
    // link (the previous token is overwritten), which is confusing for users
    // who clicked "forgot password" twice. Returns the same {ok:true} as every
    // other branch so anti-enumeration is preserved.
    const now = Date.now();
    if (
      business.passwordResetTokenHash &&
      business.passwordResetExpiresAt &&
      business.passwordResetExpiresAt.getTime() > now
    ) {
      const remainingMs = business.passwordResetExpiresAt.getTime() - now;
      const remainingMin = Math.ceil(remainingMs / 60_000);
      this.logger.warn(
        `[SECURITY] cooldown_active forgot-password — email=${maskEmail(normalizedEmail)} ` +
          `ip=${ip ?? 'unknown'} — skipped, existing valid token, expires in ${remainingMin}m`,
      );
      return { ok: true };
    }

    // High-entropy token; only its SHA-256 hash is stored. The raw token goes
    // out in the email link and is never persisted.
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

    this.logger.log(`Password reset link emailed to ${business.ownerEmail}`);
    return { ok: true };
  }

  /**
   * Step 2 of reset: validate the token, set the new password, clear the token,
   * and bump tokenVersion so every outstanding session is invalidated.
   */
  async resetPassword(token: string, newPassword: string): Promise<{ ok: true }> {
    const business = await this.prisma.business.findFirst({
      where: { passwordResetTokenHash: sha256(token) },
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

    this.logger.log(`Password reset for business ${business.id}; sessions invalidated`);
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

  private async issueTokens(
    businessId: string,
    email: string,
    tokenVersion: number,
  ): Promise<AuthTokens> {
    // Each token gets a fresh, unguessable jti. Only the refresh token's jti
    // is tracked server-side (in Redis on first use) for reuse detection;
    // including it on the access token too keeps the payload shape uniform
    // and is harmless — access tokens are short-lived and not tracked.
    const accessPayload: JwtPayload = {
      sub: businessId,
      email,
      ver: tokenVersion,
      jti: randomUUID(),
    };
    const refreshPayload: JwtPayload = {
      sub: businessId,
      email,
      ver: tokenVersion,
      jti: randomUUID(),
    };
    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAsync(accessPayload, {
        secret: this.config.get('JWT_SECRET', { infer: true }),
        expiresIn: this.config.get('JWT_ACCESS_TTL', { infer: true }),
      }),
      this.jwt.signAsync(refreshPayload, {
        secret: this.config.get('JWT_REFRESH_SECRET', { infer: true }),
        expiresIn: this.config.get('JWT_REFRESH_TTL', { infer: true }),
      }),
    ]);
    return { accessToken, refreshToken };
  }
}
