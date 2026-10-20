import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash } from "node:crypto";

import { EncryptionService } from "../common/services/encryption.service";
import { PrismaService } from "../common/services/prisma.service";
import { RedisService } from "../common/services/redis.service";
import { Prisma } from "../generated/prisma/client";
import { GoogleOAuthService, isPickerGrant } from "../inventory/google-oauth.service";

interface CachedSession {
  accessToken: string;
  expiresAt: string;
  scopes: string[];
  credentialHash: string;
}

/** Shared Google credentials. Legacy broad grants remain usable only on the server. */
@Injectable()
export class GoogleConnectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly encryption: EncryptionService,
    private readonly oauth: GoogleOAuthService,
  ) {}

  async getPickerSession(businessId: string): Promise<{ accessToken: string; expiresAt: string }> {
    const session = await this.getAccessSession(businessId);
    if (!isPickerGrant(session.scopes)) {
      throw new BadRequestException(
        "Reconnect Google to enable per-file access, then select your files again.",
      );
    }
    return { accessToken: session.accessToken, expiresAt: session.expiresAt };
  }

  async needsReconnect(businessId: string): Promise<boolean> {
    try {
      return !isPickerGrant((await this.getAccessSession(businessId)).scopes);
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof UnauthorizedException)
        return true;
      throw error;
    }
  }

  async getAccessSession(businessId: string): Promise<CachedSession> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { googleRefreshTokenEnc: true },
    });
    const encrypted = business?.googleRefreshTokenEnc;
    if (!encrypted) throw new BadRequestException("Connect Google before selecting a file.");
    const credentialHash = createHash("sha256").update(encrypted).digest("hex");
    const key = `auth:google:session:${businessId}`;
    const cached = await this.redis.get(key);
    if (cached) {
      try {
        const session = JSON.parse(cached) as CachedSession;
        if (
          session.credentialHash === credentialHash &&
          typeof session.accessToken === "string" &&
          Array.isArray(session.scopes) &&
          session.scopes.every((scope) => typeof scope === "string") &&
          new Date(session.expiresAt).getTime() > Date.now() + 60_000
        )
          return session;
      } catch {
        /* Refresh a corrupt cache entry. */
      }
    }
    let refreshToken: string;
    try {
      refreshToken = this.encryption.decrypt(encrypted);
    } catch {
      throw new BadRequestException("Stored Google access is unreadable. Please reconnect Google.");
    }
    let refreshed;
    try {
      refreshed = await this.oauth.refreshAccessToken(refreshToken);
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ServiceUnavailableException)
        throw error;
      throw new ServiceUnavailableException("Google is unavailable. Please try again shortly.");
    }
    const session: CachedSession = {
      accessToken: refreshed.accessToken,
      expiresAt: refreshed.expiresAt.toISOString(),
      scopes: refreshed.scopes,
      credentialHash,
    };
    const ttl = Math.floor((refreshed.expiresAt.getTime() - Date.now()) / 1000) - 60;
    if (ttl > 0) await this.redis.set(key, JSON.stringify(session), "EX", ttl);
    return session;
  }

  async invalidateCaches(businessId: string): Promise<void> {
    await this.redis.del(
      `auth:google:session:${businessId}`,
      `auth:gsheets:accessToken:${businessId}`,
      `inventory:gsheets:${businessId}`,
      `inventory:mode:${businessId}`,
    );
  }

  async disconnect(businessId: string): Promise<{ disconnected: true }> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { googleRefreshTokenEnc: true },
    });
    if (business?.googleRefreshTokenEnc) {
      let refreshToken: string;
      try {
        refreshToken = this.encryption.decrypt(business.googleRefreshTokenEnc);
      } catch {
        throw new ServiceUnavailableException(
          "Stored Google credentials cannot be read. Remove Employee access in your Google account and contact support to reset the connection.",
        );
      }
      await this.oauth.revokeToken(refreshToken);
    }
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        googleRefreshTokenEnc: null,
        googleSheetId: null,
        googleSheetColumnMap: Prisma.DbNull,
        googleSheetLastOkAt: null,
        inventoryMode: "MANAGED",
      },
    });
    await this.invalidateCaches(businessId);
    return { disconnected: true };
  }
}
