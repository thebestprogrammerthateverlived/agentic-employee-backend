import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import type { EnvConfig } from "../common/config/env.config";
import { EncryptionService } from "../common/services/encryption.service";
import { PrismaService } from "../common/services/prisma.service";
import { RedisService } from "../common/services/redis.service";
import { GoogleConnectionService } from "../google/google-connection.service";
import { ConnectSheetDto } from "./dto/connect-sheet.dto";
import { GoogleOAuthService } from "./google-oauth.service";
import {
  GoogleSheetsInventorySource,
  googleSheetErrorMessage,
} from "./google-sheets-inventory.source";
import { InventorySourceRouter } from "./inventory-source.router";

interface StatePayload {
  businessId: string;
  nonce: string;
  ts: number;
  returnTo: "/inventory" | "/settings";
}
const STATE_MAX_AGE_MS = 10 * 60 * 1000;
const STATE_COOKIE = "google_connect_nonce";
const STATE_COOKIE_PATH = "/inventory/connect/google-sheets";
const CONSUME_STATE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

@Controller("inventory/connect/google-sheets")
export class InventoryConnectController {
  private readonly logger = new Logger(InventoryConnectController.name);

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly oauth: GoogleOAuthService,
    private readonly sheets: GoogleSheetsInventorySource,
    private readonly router: InventorySourceRouter,
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly google: GoogleConnectionService,
    private readonly redis: RedisService,
  ) {}

  @Get("start")
  @UseGuards(JwtAuthGuard)
  @Header("Cache-Control", "no-store")
  async start(
    @CurrentUser("businessId") businessId: string,
    @Query("returnTo") returnTo: string = "/inventory",
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ authorizeUrl: string }> {
    if (returnTo !== "/inventory" && returnTo !== "/settings") {
      throw new BadRequestException(
        "Unsupported Google connection return destination.",
      );
    }
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { googleRefreshTokenEnc: true },
    });
    if (!business) throw new BadRequestException("Business not found.");
    if (business.googleRefreshTokenEnc) {
      throw new BadRequestException(
        "Disconnect Google before reconnecting to change its permissions.",
      );
    }
    const payload: StatePayload = {
      businessId,
      nonce: randomBytes(16).toString("hex"),
      ts: Date.now(),
      returnTo,
    };
    const authorizeUrl = this.oauth.getAuthorizeUrl(this.signState(payload));
    await this.redis.set(
      `auth:google:state:${payload.nonce}`,
      "1",
      "EX",
      STATE_MAX_AGE_MS / 1000,
      "NX",
    );
    reply.setCookie(STATE_COOKIE, payload.nonce, {
      httpOnly: true,
      secure: this.config.get("COOKIE_SECURE", { infer: true }),
      sameSite: "lax",
      path: STATE_COOKIE_PATH,
      maxAge: STATE_MAX_AGE_MS / 1000,
    });
    return { authorizeUrl };
  }

  @Get("callback")
  async callback(
    @Query("code") code: string | undefined,
    @Query("state") state: string | undefined,
    @Query("error") error: string | undefined,
    @Res() reply: FastifyReply,
    @Req() request: FastifyRequest,
  ): Promise<FastifyReply> {
    const frontend = (
      this.config.get("FRONTEND_URL", { infer: true }) ??
      "http://localhost:3001"
    ).replace(/\/$/, "");
    const redirect = (
      path: StatePayload["returnTo"],
      status: "ok" | "error",
      reason?: string,
    ) =>
      reply
        .status(302)
        .redirect(
          `${frontend}${path}?connected=google&status=${status}${reason ? `&reason=${encodeURIComponent(reason)}` : ""}`,
        );
    if (typeof state !== "string" || !state || state.length > 2048) {
      return redirect("/inventory", "error", "missing_code_or_state");
    }
    let payload: StatePayload;
    try {
      payload = this.verifyState(state);
      const cookie = request.cookies?.[STATE_COOKIE];
      if (
        typeof cookie !== "string" ||
        cookie.length !== payload.nonce.length ||
        !timingSafeEqual(Buffer.from(cookie), Buffer.from(payload.nonce))
      ) {
        throw new UnauthorizedException(
          "Google connection belongs to another browser",
        );
      }
      const consumed = await this.redis.eval(
        CONSUME_STATE_SCRIPT,
        1,
        `auth:google:state:${payload.nonce}`,
        "1",
      );
      if (Number(consumed) !== 1)
        throw new UnauthorizedException("State already used or expired");
    } catch {
      return redirect("/inventory", "error", "invalid_state");
    }
    reply.clearCookie(STATE_COOKIE, {
      httpOnly: true,
      secure: this.config.get("COOKIE_SECURE", { infer: true }),
      sameSite: "lax",
      path: STATE_COOKIE_PATH,
    });
    if (error)
      return redirect(
        payload.returnTo,
        "error",
        error === "access_denied"
          ? "access_denied"
          : "google_authorization_failed",
      );
    if (typeof code !== "string" || !code || code.length > 4096)
      return redirect(payload.returnTo, "error", "missing_code_or_state");
    try {
      const { refreshToken } = await this.oauth.exchangeCodeForTokens(code);
      const saved = await this.prisma.business.updateMany({
        where: { id: payload.businessId, googleRefreshTokenEnc: null },
        data: { googleRefreshTokenEnc: this.encryption.encrypt(refreshToken) },
      });
      if (saved.count !== 1)
        throw new UnauthorizedException("Google is already connected");
      await this.google.invalidateCaches(payload.businessId);
    } catch {
      this.logger.warn(
        `Google connection failed for business=${payload.businessId}`,
      );
      return redirect(payload.returnTo, "error", "google_connection_failed");
    }
    return redirect(payload.returnTo, "ok");
  }

  @Post("picker-session")
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  pickerSession(@CurrentUser("businessId") businessId: string) {
    return this.google.getPickerSession(businessId);
  }

  @Post("sheet")
  @UseGuards(JwtAuthGuard)
  async saveSheet(
    @CurrentUser("businessId") businessId: string,
    @Body() dto: ConnectSheetDto,
  ): Promise<{ ok: boolean; reason?: string }> {
    await this.google.getPickerSession(businessId);
    let columnMap: Record<string, string>;
    try {
      columnMap = await this.sheets.validateSheetSelection(
        businessId,
        dto.sheetId,
        dto.columnMap,
      );
    } catch (error) {
      this.logger.warn(
        `Google spreadsheet selection failed for business=${businessId}`,
      );
      return {
        ok: false,
        reason: googleSheetErrorMessage(
          error,
          this.config.get("NODE_ENV", { infer: true }) === "production",
        ),
      };
    }
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        googleSheetId: dto.sheetId,
        googleSheetColumnMap: columnMap,
        googleSheetLastOkAt: new Date(),
      },
    });
    await this.google.invalidateCaches(businessId);
    return { ok: true };
  }

  @Post("disconnect")
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async disconnect(
    @CurrentUser("businessId") businessId: string,
  ): Promise<{ disconnected: true }> {
    const result = await this.google.disconnect(businessId);
    await this.router.invalidateModeCache(businessId);
    return result;
  }

  @Get("status")
  @UseGuards(JwtAuthGuard)
  async status(@CurrentUser("businessId") businessId: string) {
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
    const connected = !!business?.googleRefreshTokenEnc;
    return {
      connected,
      needsReconnect: connected
        ? await this.google.needsReconnect(businessId)
        : false,
      sheetId: business?.googleSheetId ?? null,
      columnMap:
        (business?.googleSheetColumnMap as Record<string, string> | null) ??
        null,
      lastOkAt: business?.googleSheetLastOkAt?.toISOString() ?? null,
      mode:
        (business?.inventoryMode as "MANAGED" | "EXTERNAL_GOOGLE_SHEETS") ??
        "MANAGED",
    };
  }

  private signState(payload: StatePayload): string {
    const json = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${json}.${createHmac("sha256", this.stateSecret()).update(json).digest("base64url")}`;
  }

  private verifyState(state: string): StatePayload {
    const dot = state.lastIndexOf(".");
    if (dot < 0) throw new UnauthorizedException("Malformed state");
    const json = state.slice(0, dot);
    const sig = Buffer.from(state.slice(dot + 1));
    const expected = Buffer.from(
      createHmac("sha256", this.stateSecret()).update(json).digest("base64url"),
    );
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected))
      throw new UnauthorizedException("Invalid state");
    let payload: StatePayload;
    try {
      payload = JSON.parse(
        Buffer.from(json, "base64url").toString("utf8"),
      ) as StatePayload;
    } catch {
      throw new UnauthorizedException("Malformed state");
    }
    if (
      !payload ||
      typeof payload.businessId !== "string" ||
      !payload.businessId ||
      typeof payload.nonce !== "string" ||
      !/^[a-f0-9]{32}$/.test(payload.nonce) ||
      !Number.isSafeInteger(payload.ts) ||
      payload.ts > Date.now() ||
      Date.now() - payload.ts > STATE_MAX_AGE_MS ||
      (payload.returnTo !== "/inventory" && payload.returnTo !== "/settings")
    ) {
      throw new UnauthorizedException("Invalid or expired state");
    }
    return payload;
  }

  private stateSecret(): string {
    return this.config.get("JWT_SECRET", { infer: true });
  }
}
