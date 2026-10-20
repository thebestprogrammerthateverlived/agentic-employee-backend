import { Injectable, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import type { EnvConfig } from "../common/config/env.config";

const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export const GOOGLE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

export function isPickerGrant(scopes: string[]): boolean {
  return scopes.length === 1 && scopes[0] === GOOGLE_FILE_SCOPE;
}

export interface ExchangeResult {
  refreshToken: string;
  accessToken: string;
  expiresAt: Date;
  scopes: string[];
}

export interface RefreshResult {
  accessToken: string;
  expiresAt: Date;
  scopes: string[];
}

interface GoogleTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

/**
 * Thin Google OAuth 2.0 client over native fetch — no `googleapis` dependency.
 * Implements the three flows the inventory adapter needs:
 *   1. Build authorize URL (offline access, force consent so we always get a
 *      refresh token on first connect).
 *   2. Exchange auth code → tokens (called by the callback controller).
 *   3. Refresh an expired access token using the stored refresh token (called
 *      by the data source on every cache miss).
 *
 * Secrets are optional in env validation (scaffold-friendly). Every public
 * method that needs them resolves env at call-time and throws
 * ServiceUnavailableException if anything is missing.
 */
@Injectable()
export class GoogleOAuthService {
  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  /**
   * Build the Google authorize URL.
   *
   * `state` should be HMAC-signed by the caller (the connect controller) so the
   * callback can attribute the returned `code` to a businessId without a
   * session cookie. We don't sign it here — the controller already owns that.
   */
  getAuthorizeUrl(state: string): string {
    const { clientId, redirectUri } = this.requireConfig();
    const url = new URL(GOOGLE_AUTHORIZE_URL);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", GOOGLE_FILE_SCOPE);
    url.searchParams.set("access_type", "offline");
    // Force consent so we always get a fresh refresh_token — without this,
    // re-connecting the same Google account leaves us with only the original
    // refresh token (which we may not have stored).
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);
    return url.toString();
  }

  async exchangeCodeForTokens(code: string): Promise<ExchangeResult> {
    const { clientId, clientSecret, redirectUri } = this.requireConfig();

    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    });

    const data = await this.requestTokens(body);

    const scopes = this.parseScopes(data.scope);
    if (!isPickerGrant(scopes)) {
      throw new UnauthorizedException(
        "Reconnect Google with per-file access. Remove the previous Google connection before trying again.",
      );
    }
    if (!data.refresh_token) {
      // Google only returns a refresh token on the first consent. Because we
      // pass prompt=consent above, this should not happen — flag it loudly.
      throw new UnauthorizedException(
        "Google did not return a refresh token. Disconnect from Google Account permissions and try again.",
      );
    }

    return {
      refreshToken: data.refresh_token,
      accessToken: data.access_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
      scopes,
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<RefreshResult> {
    const { clientId, clientSecret } = this.requireConfig();

    const body = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
    });

    const data = await this.requestTokens(body);

    return {
      accessToken: data.access_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
      scopes: this.parseScopes(data.scope),
    };
  }

  private async requestTokens(body: URLSearchParams): Promise<GoogleTokenResponse> {
    let response: Response;
    let data: GoogleTokenResponse;
    try {
      response = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      data = (await response.json()) as GoogleTokenResponse;
    } catch {
      throw new ServiceUnavailableException("Google is unavailable. Please try again shortly.");
    }
    if (!response.ok) {
      if (
        response.status < 500 &&
        response.status !== 429 &&
        (data.error === "invalid_grant" || data.error === "access_denied")
      ) {
        throw new UnauthorizedException(
          "Google access expired or was removed. Please reconnect Google.",
        );
      }
      throw new ServiceUnavailableException(
        "Google is unavailable or incorrectly configured. Please try again shortly.",
      );
    }
    if (
      !data ||
      typeof data.access_token !== "string" ||
      !data.access_token ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0
    ) {
      throw new ServiceUnavailableException(
        "Google returned an incomplete authorization response. Please try again.",
      );
    }
    return data;
  }

  async revokeToken(token: string): Promise<void> {
    let res: Response;
    try {
      res = await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ServiceUnavailableException(
        "Could not revoke Google access. Please retry disconnecting.",
      );
    }
    if (res.ok) return;
    if (res.status === 400) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (data.error === "invalid_token" || data.error === "invalid_grant") return;
    }
    throw new ServiceUnavailableException(
      "Could not revoke Google access. Please retry disconnecting.",
    );
  }

  private parseScopes(scope?: string): string[] {
    return typeof scope === "string" ? [...new Set(scope.split(/\s+/).filter(Boolean))] : [];
  }

  /** Returns OAuth config or throws — secrets are optional in env validation
   * so each call site enforces presence at the boundary. */
  private requireConfig(): {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  } {
    const clientId = this.config.get("GOOGLE_OAUTH_CLIENT_ID", { infer: true });
    const clientSecret = this.config.get("GOOGLE_OAUTH_CLIENT_SECRET", {
      infer: true,
    });
    const redirectUri = this.config.get("GOOGLE_OAUTH_REDIRECT_URI", {
      infer: true,
    });

    if (!clientId || !clientSecret || !redirectUri) {
      throw new ServiceUnavailableException(
        "Google Sheets connect is not configured. Set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, and GOOGLE_OAUTH_REDIRECT_URI.",
      );
    }

    return { clientId, clientSecret, redirectUri };
  }
}
