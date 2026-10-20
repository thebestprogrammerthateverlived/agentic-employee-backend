import { ConfigService } from "@nestjs/config";
import { createHmac } from "node:crypto";
import { EnvConfig } from "../common/config/env.config";
import { EncryptionService } from "../common/services/encryption.service";
import { InventoryConnectController } from "./inventory-connect.controller";

const secret = "a-secret-longer-than-thirty-two-chars";
const signState = (payload: unknown) => {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
};
describe("Inventory Google OAuth state boundary", () => {
  let controller: InventoryConnectController;
  let entries: Map<string, string>;
  let oauth: any;
  let prisma: any;
  let google: any;
  let reply: any;
  let browser: any;
  let storedCredential: string | null;
  beforeEach(() => {
    const config = new ConfigService<EnvConfig, true>({
      JWT_SECRET: secret,
      FRONTEND_URL: "https://app.example.test",
      ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    });
    const encryption = new EncryptionService(config);
    encryption.onModuleInit();
    entries = new Map();
    storedCredential = null;
    browser = { cookies: {} };
    const redis = {
      set: async (key: string, value: string) => {
        entries.set(key, value);
        return "OK";
      },
      eval: async (_script: string, _count: number, key: string, value: string) => {
        if (entries.get(key) !== value) return 0;
        entries.delete(key);
        return 1;
      },
    };
    oauth = {
      getAuthorizeUrl: (state: string) => `https://accounts.example.test/auth?state=${state}`,
      exchangeCodeForTokens: jest.fn(async () => ({ refreshToken: "private-refresh" })),
    };
    prisma = {
      business: {
        findUnique: jest.fn(async () => ({ googleRefreshTokenEnc: storedCredential })),
        update: jest.fn(async ({ data }: any) => {
          storedCredential = data.googleRefreshTokenEnc;
          return {};
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (storedCredential !== where.googleRefreshTokenEnc) return { count: 0 };
          storedCredential = data.googleRefreshTokenEnc;
          return { count: 1 };
        }),
      },
    };
    google = {
      invalidateCaches: jest.fn(async () => undefined),
      getPickerSession: jest.fn(async () => ({
        accessToken: "access",
        expiresAt: "2026-10-20T01:00:00Z",
      })),
      needsReconnect: jest.fn(async () => true),
    };
    controller = new (InventoryConnectController as any)(
      config,
      oauth,
      {},
      { invalidateModeCache: async () => undefined },
      prisma,
      encryption,
      google,
      redis,
    );
    reply = {
      status: jest.fn().mockReturnThis(),
      redirect: jest.fn().mockReturnThis(),
      setCookie: jest.fn((name: string, value: string) => {
        browser.cookies[name] = value;
      }),
      clearCookie: jest.fn((name: string) => {
        delete browser.cookies[name];
      }),
    };
  });

  it("signs the allowlisted settings return path and consumes callback state once", async () => {
    const { authorizeUrl } = await (controller.start as any)("seller-a", "/settings", reply);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    await controller.callback("code", state, undefined, reply, browser);
    expect(reply.redirect).toHaveBeenLastCalledWith(
      "https://app.example.test/settings?connected=google&status=ok",
    );
    expect(prisma.business.updateMany.mock.calls[0][0].where).toEqual({
      id: "seller-a",
      googleRefreshTokenEnc: null,
    });
    expect(prisma.business.updateMany.mock.calls[0][0].data.googleRefreshTokenEnc).not.toBe(
      "private-refresh",
    );
    await controller.callback("code", state, undefined, reply, browser);
    expect(reply.redirect).toHaveBeenLastCalledWith(
      "https://app.example.test/inventory?connected=google&status=error&reason=invalid_state",
    );
    expect(oauth.exchangeCodeForTokens).toHaveBeenCalledTimes(1);
  });

  it.each(["https://evil.example", "//evil.example", "/settings?next=evil", "/inventory/"])(
    "rejects returnTo %s",
    async (returnTo) => {
      await expect(
        Promise.resolve().then(() => (controller.start as any)("seller-a", returnTo, reply)),
      ).rejects.toThrow(/return|destination/i);
    },
  );

  it("requires an explicit disconnect before starting another authorization", async () => {
    storedCredential = "existing-encrypted-token";
    await expect(controller.start("seller-a", "/settings", reply)).rejects.toThrow(/disconnect/i);
    expect(entries.size).toBe(0);
  });

  it("does not overwrite a connection completed by another callback", async () => {
    const { authorizeUrl } = await controller.start("seller-a", "/settings", reply);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    storedCredential = "winning-connection";
    await controller.callback("code", state, undefined, reply, browser);
    expect(reply.redirect).toHaveBeenCalledWith(
      "https://app.example.test/settings?connected=google&status=error&reason=google_connection_failed",
    );
    expect(google.invalidateCaches).not.toHaveBeenCalled();
    expect(storedCredential).toBe("winning-connection");
  });

  it.each([{}, { cookies: { google_connect_nonce: "wrong-browser" } }])(
    "rejects a callback from a different browser without consuming legitimate state",
    async (otherBrowser) => {
      const { authorizeUrl } = await controller.start("seller-a", "/settings", reply);
      const state = new URL(authorizeUrl).searchParams.get("state")!;
      await controller.callback("code", state, undefined, reply, otherBrowser as any);
      expect(oauth.exchangeCodeForTokens).not.toHaveBeenCalled();
      expect(entries.size).toBe(1);
      await controller.callback("code", state, undefined, reply, browser);
      expect(reply.redirect).toHaveBeenLastCalledWith(
        "https://app.example.test/settings?connected=google&status=ok",
      );
      expect(reply.clearCookie).toHaveBeenCalled();
    },
  );

  it("rejects future-dated signed state before exchanging credentials", async () => {
    const state = signState({
      businessId: "seller-a",
      nonce: "nonce",
      ts: Date.now() + 60_000,
      returnTo: "/settings",
    });
    await controller.callback("code", state, undefined, reply, browser);
    expect(reply.redirect).toHaveBeenCalledWith(
      "https://app.example.test/inventory?connected=google&status=error&reason=invalid_state",
    );
    expect(oauth.exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it("returns consent denial to its verified settings path without persisting credentials", async () => {
    const { authorizeUrl } = await (controller.start as any)("seller-a", "/settings", reply);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    await controller.callback(undefined, state, "access_denied", reply, browser);
    expect(reply.redirect).toHaveBeenCalledWith(
      "https://app.example.test/settings?connected=google&status=error&reason=access_denied",
    );
    expect(prisma.business.updateMany).not.toHaveBeenCalled();
  });
});
