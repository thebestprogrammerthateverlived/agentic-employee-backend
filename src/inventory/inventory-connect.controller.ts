import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Query,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyReply } from 'fastify';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { EnvConfig } from '../common/config/env.config';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { ConnectSheetDto } from './dto/connect-sheet.dto';
import { GoogleOAuthService } from './google-oauth.service';
import { GoogleSheetsInventorySource } from './google-sheets-inventory.source';
import { InventorySourceRouter } from './inventory-source.router';

interface StatePayload {
  businessId: string;
  nonce: string;
  ts: number;
}

const STATE_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Google-Sheets connect endpoints. The OAuth callback is intentionally NOT
 * guarded — it's hit by Google, not the seller's browser session. We
 * authenticate the callback by HMAC-signing the `state` parameter on the way
 * out and verifying it on the way back. Everything else is JWT-guarded.
 */
@Controller('inventory/connect/google-sheets')
export class InventoryConnectController {
  private readonly logger = new Logger(InventoryConnectController.name);

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly oauth: GoogleOAuthService,
    private readonly sheets: GoogleSheetsInventorySource,
    private readonly router: InventorySourceRouter,
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
  ) {}

  // --------------------------------------------------------------------------
  // 1. Start: dashboard hits this to get the Google authorize URL.
  // --------------------------------------------------------------------------

  @Get('start')
  @UseGuards(JwtAuthGuard)
  start(
    @CurrentUser('businessId') businessId: string,
  ): { authorizeUrl: string } {
    const state = this.signState({
      businessId,
      nonce: randomBytes(16).toString('hex'),
      ts: Date.now(),
    });
    return { authorizeUrl: this.oauth.getAuthorizeUrl(state) };
  }

  // --------------------------------------------------------------------------
  // 2. Callback: Google redirects the seller's browser here with ?code&state.
  //    No JWT guard — verified by HMAC on the state param.
  // --------------------------------------------------------------------------

  @Get('callback')
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() reply: FastifyReply,
  ): Promise<FastifyReply> {
    const frontend =
      this.config.get('FRONTEND_URL', { infer: true }) ??
      'http://localhost:3001';

    if (error) {
      this.logger.warn(`Google OAuth callback returned error=${error}`);
      return reply.status(302).redirect(
        `${frontend}/inventory?connected=google&status=error&reason=${encodeURIComponent(
          error,
        )}`,
      );
    }
    if (!code || !state) {
      return reply.status(302).redirect(
        `${frontend}/inventory?connected=google&status=error&reason=missing_code_or_state`,
      );
    }

    let payload: StatePayload;
    try {
      payload = this.verifyState(state);
    } catch (err) {
      this.logger.warn(
        `Google OAuth callback state verification failed: ${
          (err as Error).message
        }`,
      );
      return reply.status(302).redirect(
        `${frontend}/inventory?connected=google&status=error&reason=invalid_state`,
      );
    }

    try {
      const { refreshToken } = await this.oauth.exchangeCodeForTokens(code);
      const refreshTokenEnc = this.encryption.encrypt(refreshToken);
      await this.prisma.business.update({
        where: { id: payload.businessId },
        data: { googleRefreshTokenEnc: refreshTokenEnc },
      });
      this.logger.log(
        `Google Sheets refresh token saved for business=${payload.businessId}`,
      );
    } catch (err) {
      this.logger.warn(
        `Google OAuth token exchange failed for business=${payload.businessId}: ${
          (err as Error).message
        }`,
      );
      return reply.status(302).redirect(
        `${frontend}/inventory?connected=google&status=error&reason=${encodeURIComponent(
          (err as Error).message,
        )}`,
      );
    }

    return reply.status(302).redirect(
      `${frontend}/inventory?connected=google&status=ok`,
    );
  }

  // --------------------------------------------------------------------------
  // 3. Save sheet: persist the chosen sheetId (and an optional explicit column
  //    map), then run a healthCheck so the seller sees errors immediately.
  // --------------------------------------------------------------------------

  @Post('sheet')
  @UseGuards(JwtAuthGuard)
  async saveSheet(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: ConnectSheetDto,
  ): Promise<{ ok: boolean; reason?: string }> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { googleRefreshTokenEnc: true },
    });
    if (!business?.googleRefreshTokenEnc) {
      throw new BadRequestException(
        'Google account is not connected. Connect Google first.',
      );
    }

    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        googleSheetId: dto.sheetId,
        // Only overwrite column map if the caller passed one; otherwise leave
        // it null so the adapter auto-detects on first read.
        ...(dto.columnMap ? { googleSheetColumnMap: dto.columnMap } : {}),
      },
    });

    return this.sheets.healthCheck(businessId);
  }

  // --------------------------------------------------------------------------
  // 4. Disconnect: wipe Google fields + revert to MANAGED.
  // --------------------------------------------------------------------------

  @Post('disconnect')
  @UseGuards(JwtAuthGuard)
  async disconnect(
    @CurrentUser('businessId') businessId: string,
  ): Promise<{ disconnected: true }> {
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        googleRefreshTokenEnc: null,
        googleSheetId: null,
        googleSheetColumnMap: undefined,
        googleSheetLastOkAt: null,
        inventoryMode: 'MANAGED',
      },
    });
    await this.router.invalidateModeCache(businessId);
    this.logger.log(`Google Sheets disconnected for business=${businessId}`);
    return { disconnected: true };
  }

  // --------------------------------------------------------------------------
  // 5. Status: dashboard polls this to render the panel.
  // --------------------------------------------------------------------------

  @Get('status')
  @UseGuards(JwtAuthGuard)
  async status(@CurrentUser('businessId') businessId: string): Promise<{
    connected: boolean;
    sheetId: string | null;
    columnMap: Record<string, string> | null;
    lastOkAt: string | null;
    mode: 'MANAGED' | 'EXTERNAL_GOOGLE_SHEETS';
  }> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        googleRefreshTokenEnc: true,
        googleSheetId: true,
        googleSheetColumnMap: true,
        googleSheetLastOkAt: true,
        inventoryMode: true,
      },
    });
    return {
      connected: !!business?.googleRefreshTokenEnc,
      sheetId: business?.googleSheetId ?? null,
      columnMap:
        (business?.googleSheetColumnMap as Record<string, string> | null) ??
        null,
      lastOkAt: business?.googleSheetLastOkAt?.toISOString() ?? null,
      mode: (business?.inventoryMode as 'MANAGED' | 'EXTERNAL_GOOGLE_SHEETS') ??
        'MANAGED',
    };
  }

  // --------------------------------------------------------------------------
  // HMAC state helpers.
  // --------------------------------------------------------------------------

  private signState(payload: StatePayload): string {
    const json = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', this.stateSecret())
      .update(json)
      .digest('base64url');
    return `${json}.${sig}`;
  }

  private verifyState(state: string): StatePayload {
    const dot = state.lastIndexOf('.');
    if (dot < 0) throw new UnauthorizedException('Malformed state');
    const json = state.slice(0, dot);
    const sig = state.slice(dot + 1);

    const expected = createHmac('sha256', this.stateSecret())
      .update(json)
      .digest('base64url');

    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expected);
    if (
      sigBuf.length !== expectedBuf.length ||
      !timingSafeEqual(sigBuf, expectedBuf)
    ) {
      throw new UnauthorizedException('Invalid state signature');
    }

    let payload: StatePayload;
    try {
      payload = JSON.parse(Buffer.from(json, 'base64url').toString('utf8')) as StatePayload;
    } catch {
      throw new UnauthorizedException('Malformed state payload');
    }
    if (!payload.businessId || typeof payload.ts !== 'number') {
      throw new UnauthorizedException('Incomplete state payload');
    }
    if (Date.now() - payload.ts > STATE_MAX_AGE_MS) {
      throw new UnauthorizedException('State expired');
    }
    return payload;
  }

  private stateSecret(): string {
    return this.config.get('JWT_SECRET', { infer: true });
  }
}
