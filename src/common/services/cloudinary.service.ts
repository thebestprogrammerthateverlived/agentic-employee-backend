import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';

import { EnvConfig } from '../config/env.config';

const CLOUDINARY_API = 'https://api.cloudinary.com/v1_1';
const REQUEST_TIMEOUT_MS = 30_000;

export interface CloudinaryUploadOptions {
  folder?: string;
  publicId?: string;
  tags?: string[];
}

export interface CloudinaryUploadResult {
  secureUrl: string;
  publicId: string;
  bytes: number;
}

interface CloudinaryRestResponse {
  secure_url?: string;
  public_id?: string;
  bytes?: number;
  error?: { message?: string };
}

/**
 * Cloudinary signed-upload helper. Server-side only — for the inbound WhatsApp
 * media path (refund proof photos), the bytes already live on our backend after
 * the two-step Meta media download, so we sign + POST straight to Cloudinary.
 *
 * Signature algorithm verified live 2026-05-29 against
 *   https://cloudinary.com/documentation/authentication_signatures
 * and
 *   https://cloudinary.com/documentation/image_upload_api_reference
 *
 * Algorithm:
 *  1. Take all signable params (everything except `file`, `cloud_name`,
 *     `resource_type`, `api_key`, `signature`).
 *  2. Sort alphabetically by key, build `key=value&…` query string.
 *  3. Append API secret (no separator).
 *  4. Hash with SHA-1 (Cloudinary SDK default; SHA-256 is opt-in).
 *
 * NO `cloudinary` npm package — native `fetch` + native `FormData`.
 *
 * Production-strict: if any of CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY /
 * CLOUDINARY_API_SECRET is missing AND NODE_ENV === 'production', the first
 * use throws ServiceUnavailableException. Non-production callers are expected
 * to handle the missing-config case (the WhatsApp webhook falls back to inline
 * base64 data URLs).
 */
@Injectable()
export class CloudinaryService {
  private readonly logger = new Logger(CloudinaryService.name);

  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  /** Whether all three credentials are present. */
  isConfigured(): boolean {
    return Boolean(
      this.config.get('CLOUDINARY_CLOUD_NAME', { infer: true }) &&
        this.config.get('CLOUDINARY_API_KEY', { infer: true }) &&
        this.config.get('CLOUDINARY_API_SECRET', { infer: true }),
    );
  }

  private creds(): {
    cloudName: string;
    apiKey: string;
    apiSecret: string;
  } {
    const cloudName = this.config.get('CLOUDINARY_CLOUD_NAME', { infer: true });
    const apiKey = this.config.get('CLOUDINARY_API_KEY', { infer: true });
    const apiSecret = this.config.get('CLOUDINARY_API_SECRET', { infer: true });
    const env = this.config.get('NODE_ENV', { infer: true });
    if (!cloudName || !apiKey || !apiSecret) {
      if (env === 'production') {
        throw new ServiceUnavailableException(
          'Cloudinary is not configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET.',
        );
      }
      throw new ServiceUnavailableException(
        'Cloudinary not configured (dev) — caller should fall back.',
      );
    }
    return { cloudName, apiKey, apiSecret };
  }

  /**
   * Build the Cloudinary signature for a set of upload params.
   *
   * Excludes `file`, `cloud_name`, `resource_type`, `api_key`, `signature` from
   * the signable set per Cloudinary's docs. Sorts the rest alphabetically by
   * key, joins as `key=value` pairs with `&`, appends the API secret with no
   * separator, hashes with SHA-1, returns hex.
   *
   * Multi-value params (tags) are serialised as a comma-separated string —
   * which is also how Cloudinary expects them in the form body.
   */
  private buildSignature(
    params: Record<string, string>,
    apiSecret: string,
  ): string {
    const excluded = new Set([
      'file',
      'cloud_name',
      'resource_type',
      'api_key',
      'signature',
    ]);
    const sortedKeys = Object.keys(params)
      .filter((k) => !excluded.has(k) && params[k] !== undefined && params[k] !== '')
      .sort();
    const toSign = sortedKeys.map((k) => `${k}=${params[k]}`).join('&');
    return createHash('sha1')
      .update(`${toSign}${apiSecret}`)
      .digest('hex');
  }

  /**
   * Upload a Buffer (e.g. bytes pulled from Meta's media URL) to Cloudinary.
   * Folder defaults to `whatsapp-smart-assist/inbound-media/{businessId}` when
   * the caller passes a `folder` of that shape, but `opts.folder` overrides it.
   */
  async uploadImage(
    buffer: Buffer,
    mimeType: string,
    opts: CloudinaryUploadOptions = {},
  ): Promise<CloudinaryUploadResult> {
    const { cloudName, apiKey, apiSecret } = this.creds();

    const timestamp = Math.floor(Date.now() / 1000).toString();
    const folder = opts.folder ?? 'whatsapp-smart-assist/inbound-media';
    const signableParams: Record<string, string> = {
      timestamp,
      folder,
    };
    if (opts.publicId) signableParams.public_id = opts.publicId;
    if (opts.tags && opts.tags.length) {
      signableParams.tags = opts.tags.join(',');
    }
    const signature = this.buildSignature(signableParams, apiSecret);

    const form = new FormData();
    const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
    form.append('file', blob, opts.publicId ?? 'upload');
    form.append('api_key', apiKey);
    form.append('timestamp', timestamp);
    form.append('signature', signature);
    form.append('folder', folder);
    if (opts.publicId) form.append('public_id', opts.publicId);
    if (signableParams.tags) form.append('tags', signableParams.tags);

    let res: Response;
    try {
      res = await fetch(`${CLOUDINARY_API}/${cloudName}/image/upload`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network error';
      this.logger.error(`Cloudinary upload transport failure: ${msg}`);
      throw new ServiceUnavailableException('Cloudinary unreachable.');
    }

    const json = (await res.json().catch(() => ({}))) as CloudinaryRestResponse;
    if (!res.ok || !json.secure_url || !json.public_id) {
      const msg = json.error?.message ?? `Cloudinary upload failed (${res.status})`;
      this.logger.error(`Cloudinary upload error: ${msg}`);
      throw new ServiceUnavailableException(`Cloudinary error: ${msg}`);
    }

    return {
      secureUrl: json.secure_url,
      publicId: json.public_id,
      bytes: json.bytes ?? buffer.length,
    };
  }

  /**
   * Convenience wrapper: fetch bytes from a remote URL (e.g. Meta's lookaside
   * URL with the WhatsApp token), then upload to Cloudinary in one call.
   * `headers` is forwarded onto the source fetch (Meta needs `Authorization`).
   */
  async uploadFromUrl(
    remoteUrl: string,
    headers: Record<string, string>,
    opts: CloudinaryUploadOptions = {},
  ): Promise<CloudinaryUploadResult> {
    const r = await fetch(remoteUrl, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!r.ok) {
      throw new ServiceUnavailableException(
        `uploadFromUrl: source fetch failed (${r.status})`,
      );
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const mime = r.headers.get('content-type') ?? 'image/jpeg';
    return this.uploadImage(buf, mime, opts);
  }
}
