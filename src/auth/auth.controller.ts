import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { EnvConfig } from '../common/config/env.config';
import { AuthService } from './auth.service';
import { CurrentUser } from './decorators/current-user.decorator';
import { AllowUnverifiedEmail } from './decorators/allow-unverified-email.decorator';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { OriginGuard } from './guards/origin.guard';
import { AuthenticatedUser } from './strategies/jwt.strategy';

const REFRESH_COOKIE = 'refresh_token';
// Scope the cookie to the auth routes only — it's never sent to other APIs.
const REFRESH_COOKIE_PATH = '/auth';
// Keep in sync with JWT_REFRESH_TTL (7d).
const REFRESH_MAX_AGE_S = 7 * 24 * 60 * 60;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  private setRefreshCookie(reply: FastifyReply, token: string): void {
    reply.setCookie(REFRESH_COOKIE, token, {
      httpOnly: true, // not readable by JavaScript → XSS can't steal it
      secure: this.config.get('COOKIE_SECURE', { infer: true }),
      sameSite: this.config.get('COOKIE_SAMESITE', { infer: true }),
      domain: this.config.get('COOKIE_DOMAIN', { infer: true }) || undefined,
      path: REFRESH_COOKIE_PATH,
      maxAge: REFRESH_MAX_AGE_S,
    });
  }

  private clearRefreshCookie(reply: FastifyReply): void {
    reply.clearCookie(REFRESH_COOKIE, {
      path: REFRESH_COOKIE_PATH,
      httpOnly: true,
      secure: this.config.get('COOKIE_SECURE', { infer: true }),
      sameSite: this.config.get('COOKIE_SAMESITE', { infer: true }),
      domain: this.config.get('COOKIE_DOMAIN', { infer: true }) || undefined,
    });
  }

  @Post('register')
  async register(
    @Body() dto: RegisterDto,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ accessToken: string; businessId: string; userId: string }> {
    const { accessToken, refreshToken, businessId, userId } =
      await this.auth.register(dto, req.ip);
    this.setRefreshCookie(reply, refreshToken);
    return { accessToken, businessId, userId };
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() dto: LoginDto,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ accessToken: string; businessId: string; userId: string }> {
    const { accessToken, refreshToken, businessId, userId } = await this.auth.login(dto, req.ip);
    this.setRefreshCookie(reply, refreshToken);
    return { accessToken, businessId, userId };
  }

  // Public (like login): always 200 with a generic body so callers can't probe
  // which emails are registered. CORS already restricts the caller origin.
  // IP is plumbed through for per-IP rate limiting in the service.
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  forgotPassword(
    @Body() dto: ForgotPasswordDto,
    @Req() req: FastifyRequest,
  ): Promise<{ ok: true }> {
    return this.auth.forgotPassword(dto.email, req.ip);
  }

  // Public: the token is the credential. On success all existing sessions are
  // invalidated (tokenVersion bump) and the user is sent to /login by the UI.
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto): Promise<{ ok: true }> {
    return this.auth.resetPassword(dto.token, dto.password);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(OriginGuard)
  async refresh(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ accessToken: string }> {
    const token = req.cookies?.[REFRESH_COOKIE];
    if (!token) throw new UnauthorizedException('No refresh token');
    // Rotation: every refresh mints a new refresh token + cookie.
    // IP is forwarded for the reuse-detection security log.
    const { accessToken, refreshToken } = await this.auth.refresh(token, req.ip);
    this.setRefreshCookie(reply, refreshToken);
    return { accessToken };
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(OriginGuard)
  async logout(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ ok: true }> {
    const token = req.cookies?.[REFRESH_COOKIE];
    if (token) {
      await this.auth.invalidateRefreshToken(token);
    }
    this.clearRefreshCookie(reply);
    return { ok: true };
  }

  @Post('me')
  @HttpCode(HttpStatus.OK)
  @AllowUnverifiedEmail()
  @UseGuards(JwtAuthGuard)
  me(@CurrentUser() user: AuthenticatedUser): AuthenticatedUser {
    return user;
  }
}
