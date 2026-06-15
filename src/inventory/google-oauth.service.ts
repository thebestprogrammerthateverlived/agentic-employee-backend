import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../common/config/env.config';

const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

// Read-only scopes — the adapter never writes to a seller's sheet, only reads.
// Drive-readonly is included so the (future, out-of-scope) brand-doc adapter
// can list Docs without a second OAuth round-trip.
const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
];

export interface ExchangeResult {
  refreshToken: string;
  accessToken: string;
  expiresAt: Date;
}

export interface RefreshResult {
  accessToken: string;
  expiresAt: Date;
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
  private readonly logger = new Logger(GoogleOAuthService.name);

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
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', SCOPES.join(' '));
    url.searchParams.set('access_type', 'offline');
    // Force consent so we always get a fresh refresh_token — without this,
    // re-connecting the same Google account leaves us with only the original
    // refresh token (which we may not have stored).
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('include_granted_scopes', 'true');
    url.searchParams.set('state', state);
    return url.toString();
  }

  async exchangeCodeForTokens(code: string): Promise<ExchangeResult> {
    const { clientId, clientSecret, redirectUri } = this.requireConfig();

    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });

    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    const data = (await res.json().catch(() => ({}))) as GoogleTokenResponse;
    if (!res.ok || !data.access_token) {
      this.logger.warn(
        `Google code exchange failed: ${data.error ?? res.status} ${
          data.error_description ?? ''
        }`,
      );
      throw new UnauthorizedException(
        data.error_description ?? 'Google authorization failed',
      );
    }
    if (!data.refresh_token) {
      // Google only returns a refresh token on the first consent. Because we
      // pass prompt=consent above, this should not happen — flag it loudly.
      throw new UnauthorizedException(
        'Google did not return a refresh token. Disconnect from Google Account permissions and try again.',
      );
    }

    return {
      refreshToken: data.refresh_token,
      accessToken: data.access_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<RefreshResult> {
    const { clientId, clientSecret } = this.requireConfig();

    const body = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
    });

    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    const data = (await res.json().catch(() => ({}))) as GoogleTokenResponse;
    if (!res.ok || !data.access_token) {
      this.logger.warn(
        `Google token refresh failed: ${data.error ?? res.status} ${
          data.error_description ?? ''
        }`,
      );
      throw new UnauthorizedException(
        data.error_description ?? 'Google token refresh failed',
      );
    }

    return {
      accessToken: data.access_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
    };
  }

  /** Returns OAuth config or throws — secrets are optional in env validation
   * so each call site enforces presence at the boundary. */
  private requireConfig(): {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  } {
    const clientId = this.config.get('GOOGLE_OAUTH_CLIENT_ID', { infer: true });
    const clientSecret = this.config.get('GOOGLE_OAUTH_CLIENT_SECRET', {
      infer: true,
    });
    const redirectUri = this.config.get('GOOGLE_OAUTH_REDIRECT_URI', {
      infer: true,
    });

    if (!clientId || !clientSecret || !redirectUri) {
      throw new ServiceUnavailableException(
        'Google Sheets connect is not configured. Set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, and GOOGLE_OAUTH_REDIRECT_URI.',
      );
    }

    return { clientId, clientSecret, redirectUri };
  }
}

// TODO (P8 follow-up — Drive brand-doc → LLM extract): when we add the
// Drive-based brand/product-doc adapter, slot the Drive list/get helpers in
// here. We already request `drive.readonly`, so the OAuth flow won't need
// changes — only Drive REST helpers + an LLM extractor + an owner-review UI.
