import { ConfigService } from "@nestjs/config";

import { EnvConfig } from "../common/config/env.config";
import { GoogleOAuthService } from "./google-oauth.service";

const FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const config = new ConfigService<EnvConfig, true>({
  GOOGLE_OAUTH_CLIENT_ID: "client",
  GOOGLE_OAUTH_CLIENT_SECRET: "secret",
  GOOGLE_OAUTH_REDIRECT_URI: "https://api.example.test/callback",
});
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("GoogleOAuthService least privilege", () => {
  const service = new GoogleOAuthService(config);
  afterEach(() => jest.restoreAllMocks());

  it("requests only per-file access without combining earlier grants", () => {
    const url = new URL(service.getAuthorizeUrl("signed-state"));
    expect(url.searchParams.get("scope")).toBe(FILE_SCOPE);
    expect(url.searchParams.get("include_granted_scopes")).not.toBe("true");
    expect(url.searchParams.get("state")).toBe("signed-state");
  });

  it.each([
    undefined,
    "https://www.googleapis.com/auth/drive.readonly",
    `${FILE_SCOPE} https://www.googleapis.com/auth/spreadsheets.readonly`,
  ])("rejects an exchanged grant with unknown or extra scopes: %s", async (scope) => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(
      response({
        access_token: "access",
        refresh_token: "refresh",
        expires_in: 3600,
        scope,
      }),
    );
    await expect(service.exchangeCodeForTokens("code")).rejects.toThrow(/reconnect/i);
  });

  it.each([429, 500, 503])(
    "reports temporary Google refresh failures as unavailable (%s)",
    async (status) => {
      jest
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(response({ error: "temporarily_unavailable" }, status));
      await expect(service.refreshAccessToken("refresh")).rejects.toMatchObject({ status: 503 });
    },
  );

  it("reports network failure without telling the user to reconnect", async () => {
    jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network unavailable"));
    await expect(service.refreshAccessToken("refresh")).rejects.toMatchObject({ status: 503 });
  });

  it("reports a revoked refresh grant as requiring reconnect", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(response({ error: "invalid_grant" }, 400));
    await expect(service.refreshAccessToken("refresh")).rejects.toMatchObject({ status: 401 });
  });

  it("returns granted scopes from refresh for migration detection", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(
      response({
        access_token: "server-only",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/drive.readonly",
      }),
    );
    await expect(service.refreshAccessToken("refresh")).resolves.toMatchObject({
      scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    });
  });
});
