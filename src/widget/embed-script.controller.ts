import { Controller, Get, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyReply } from 'fastify';
import { createHash } from 'node:crypto';

import type { EnvConfig } from '../common/config/env.config';
import { buildEmbedScript } from './embed-script';

/**
 * Serves the loader half of the widget at `GET /widget/embed.js`.
 *
 * Two response headers here are load-bearing and easy to lose:
 *
 *  - **Cross-Origin-Resource-Policy: cross-origin.** Helmet defaults this to
 *    `same-origin` for the whole API, which is right for JSON but fatal for a
 *    file whose entire job is to be loaded by other people's websites — a
 *    classic `<script src>` is a no-cors request, so `same-origin` would make
 *    every merchant page silently fail to load the widget.
 *  - **Content-Security-Policy with `frame-ancestors 'none'` removed.** The
 *    global CSP is written for a JSON API. It doesn't restrict consumers of a
 *    script, but leaving `default-src 'none'` on a JavaScript response is
 *    confusing rather than protective, so this route states its own.
 *
 * The script is identical for every seller — their key comes from the `<script>`
 * tag's `data-agent-key` attribute — so it is built once and cached hard.
 */
@Controller('widget')
export class EmbedScriptController {
  private cached?: { body: string; etag: string };

  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  @Get('embed.js')
  serve(@Res() reply: FastifyReply): void {
    const script = this.script();

    reply
      .header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      // Public and immutable-ish: sellers get fixes on their next cache miss,
      // and an hour bounds how long a bad deploy can linger in browsers.
      .header('Cache-Control', 'public, max-age=3600')
      .header('ETag', script.etag)
      .send(script.body);
  }

  private script(): { body: string; etag: string } {
    if (this.cached) return this.cached;

    const apiBase = (this.config.get('PUBLIC_API_URL', { infer: true }) ?? '').replace(/\/+$/, '');
    const frontend = (this.config.get('FRONTEND_URL', { infer: true }) ?? '').replace(/\/+$/, '');
    const body = buildEmbedScript({ apiBase, frameUrl: `${frontend}/widget/frame` });
    const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;

    this.cached = { body, etag };
    return this.cached;
  }
}
