import { ConfigService } from "@nestjs/config";
import { EncryptionService } from "../common/services/encryption.service";
import { EnvConfig } from "../common/config/env.config";
import { GoogleOAuthService } from "../inventory/google-oauth.service";
import { GoogleConnectionService } from "./google-connection.service";

const FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("GoogleConnectionService tenant permissions", () => {
  let service: GoogleConnectionService;
  let fetchMock: jest.SpyInstance;
  let business: Record<string, unknown>;
  let data: Map<string, string>;
  let prisma: any;
  let redis: any;
  beforeEach(() => {
    const config = new ConfigService<EnvConfig, true>({
      GOOGLE_OAUTH_CLIENT_ID: "client",
      GOOGLE_OAUTH_CLIENT_SECRET: "secret",
      GOOGLE_OAUTH_REDIRECT_URI: "https://api.example.test/callback",
      ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    });
    const encryption = new EncryptionService(config);
    encryption.onModuleInit();
    business = { googleRefreshTokenEnc: encryption.encrypt("private-refresh-token") };
    data = new Map();
    prisma = {
      business: {
        findUnique: jest.fn(async ({ where }: any) => (where.id === "seller-a" ? business : null)),
        update: jest.fn(async ({ data: updates }: any) => Object.assign(business, updates)),
      },
    };
    redis = {
      get: jest.fn(async (key: string) => data.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        data.set(key, value);
        return "OK";
      }),
      del: jest.fn(async (...keys: string[]) => keys.forEach((key) => data.delete(key))),
    };
    service = new GoogleConnectionService(
      prisma,
      redis,
      encryption,
      new GoogleOAuthService(config),
    );
    fetchMock = jest.spyOn(globalThis, "fetch");
  });
  afterEach(() => jest.restoreAllMocks());

  it("keeps legacy broad tokens server-only and marks reconnect without clearing credentials", async () => {
    fetchMock.mockResolvedValue(
      json({
        access_token: "legacy-access",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/drive.readonly",
      }),
    );
    await expect(service.needsReconnect("seller-a")).resolves.toBe(true);
    await expect(service.getPickerSession("seller-a")).rejects.toThrow(/reconnect/i);
    expect(business.googleRefreshTokenEnc).toBeTruthy();
    expect(prisma.business.update).not.toHaveBeenCalled();
  });

  it("returns only a per-file token and expiry to the connected tenant", async () => {
    fetchMock.mockResolvedValue(
      json({ access_token: "picker-access", expires_in: 3600, scope: FILE_SCOPE }),
    );
    const session = await service.getPickerSession("seller-a");
    expect(session).toEqual({ accessToken: "picker-access", expiresAt: expect.any(String) });
    expect(new Date(session.expiresAt).getTime()).toBeGreaterThan(Date.now());
    await expect(service.getPickerSession("seller-b")).rejects.toThrow(/connect/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not recommend revoking an existing grant during a provider outage", async () => {
    fetchMock.mockResolvedValue(json({ error: "temporarily_unavailable" }, 503));
    await expect(service.needsReconnect("seller-a")).rejects.toMatchObject({ status: 503 });
    expect(prisma.business.update).not.toHaveBeenCalled();
  });

  it("rejects missing scope metadata instead of assuming a safe grant", async () => {
    fetchMock.mockResolvedValue(json({ access_token: "unknown-access", expires_in: 3600 }));
    await expect(service.getPickerSession("seller-a")).rejects.toThrow(/reconnect/i);
  });

  it("revokes before clearing credentials, selection and every inventory/token cache", async () => {
    [
      "inventory:gsheets:seller-a",
      "inventory:mode:seller-a",
      "auth:gsheets:accessToken:seller-a",
      "auth:google:session:seller-a",
    ].forEach((key) => data.set(key, "cached"));
    Object.assign(business, { googleSheetId: "sheet-id", inventoryMode: "EXTERNAL_GOOGLE_SHEETS" });
    fetchMock.mockResolvedValue(new Response("", { status: 200 }));
    await expect(service.disconnect("seller-a")).resolves.toEqual({ disconnected: true });
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe("https://oauth2.googleapis.com/revoke");
    expect(request.method).toBe("POST");
    expect(request.body.get("token")).toBe("private-refresh-token");
    expect(business).toMatchObject({
      googleRefreshTokenEnc: null,
      googleSheetId: null,
      inventoryMode: "MANAGED",
    });
    expect(data.size).toBe(0);
  });

  it.each([500, 403])(
    "keeps local credentials and reports revocation failure (%s)",
    async (status) => {
      fetchMock.mockResolvedValue(json({ error: "server_error" }, status));
      await expect(service.disconnect("seller-a")).rejects.toThrow(/disconnect|revoke/i);
      expect(business.googleRefreshTokenEnc).toBeTruthy();
      expect(prisma.business.update).not.toHaveBeenCalled();
    },
  );

  it("treats a known invalid token as already revoked", async () => {
    fetchMock.mockResolvedValue(json({ error: "invalid_token" }, 400));
    await expect(service.disconnect("seller-a")).resolves.toEqual({ disconnected: true });
    expect(business.googleRefreshTokenEnc).toBeNull();
  });
});
