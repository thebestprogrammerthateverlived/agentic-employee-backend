import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyCookie from '@fastify/cookie';
import rawBody from 'fastify-raw-body';

import { registerMetaFormParser } from './common/meta-form-parser';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { EnvConfig } from './common/config/env.config';
import { JsonLogger } from './common/logger/json-logger';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      // Raw body access is opt-in per route via `config: { rawBody: true }`.
      // Webhook signature guards (P2: Meta X-Hub-Signature-256, P9: Flutterwave
      // verif-hash) read req.rawBody.
      bodyLimit: 1024 * 1024, // 1 MB default; bulk-upload route overrides.
    }),
    {
      bufferLogs: true,
      logger: process.env.NODE_ENV === 'production'
        ? undefined
        : ['error', 'warn', 'log'],
    },
  );

  // Cloud Run reads structured JSON on stdout and hoists `severity` into the
  // log entry — required for severity-based alerts and a clean Logs Explorer.
  // Keep the pretty Nest default in dev so terminal output stays readable.
  if (process.env.NODE_ENV === 'production') {
    app.useLogger(new JsonLogger());
  }

  // Raw body is required by both Meta (X-Hub-Signature-256, P2) and Flutterwave
  // (verif-hash, P9) webhook guards. Global so guards can read req.rawBody
  // without per-route opt-in plumbing; per-request memory overhead is trivial.
  await app.register(rawBody, {
    field: 'rawBody',
    global: true,
    encoding: 'utf8',
    runFirst: true,
  });

  // API server emits only JSON — no scripts, styles, frames, or forms should
  // ever load from a Content-Security-Policy perspective. Strict CSP is pure
  // defense-in-depth (e.g. if a future error page accidentally renders HTML,
  // or a misconfigured route returns user input). Helmet's other defaults
  // (X-Content-Type-Options, X-Frame-Options, etc.) stay on.
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'base-uri': ["'none'"],
        'form-action': ["'none'"],
      },
    },
  });

  // Parses Cookie headers and enables reply.setCookie/clearCookie. Required for
  // the httpOnly refresh-token cookie (auth hybrid). No signing secret needed —
  // the cookie value is itself a signed JWT, verified on /auth/refresh.
  await app.register(fastifyCookie);

  // Fastify's default application/json parser throws "Body cannot be empty"
  // for body-less POSTs that still ship a `Content-Type: application/json`
  // header (e.g. /auth/logout from the frontend's fetchWithAuth defaults), and
  // the global filter then mapped that to a 500. Replace the parser to treat
  // empty bodies as {} and surface JSON parse errors as 400, not 500.
  //
  // IMPORTANT: use NestJS's `app.useBodyParser(...)` rather than calling
  // `fastify.removeContentTypeParser` + `addContentTypeParser` directly. Nest's
  // FastifyAdapter registers its own default JSON parser during
  // `registerParserMiddleware()` (called from `init()` → `listen()`), and a
  // direct addContentTypeParser here causes
  // `FST_ERR_CTP_ALREADY_PRESENT` at boot. `useBodyParser` atomically swaps
  // the parser AND sets the adapter's `isJsonRegistered` flag so Nest skips
  // its later default registration.
  app.useBodyParser('application/json', undefined, (_req, body, done) => {
    // Nest's `useBodyParser` hands the body through as a Buffer by default
    // (NestFastifyBodyParserOptions doesn't expose `parseAs`). Handle both
    // Buffer and string defensively so the parser is robust if Nest's wrapper
    // type changes in a future version.
    const raw =
      typeof body === 'string'
        ? body
        : Buffer.isBuffer(body)
          ? body.toString('utf8')
          : '';
    const str = raw.trim();
    if (str === '') {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(str));
    } catch (err) {
      const e = err as Error & { statusCode?: number };
      e.statusCode = 400;
      done(e, undefined);
    }
  });

  registerMetaFormParser(app.getHttpAdapter().getInstance());

  const config = app.get(ConfigService<EnvConfig, true>);

  // Credentialed cookies require an explicit origin (never `*`/reflect-all).
  // Allowlist: the seller app + (optionally) the separate super-admin app.
  const allowedOrigins = [
    config.get('FRONTEND_URL', { infer: true }),
    config.get('ADMIN_FRONTEND_URL', { infer: true }),
  ].filter((o): o is string => !!o);

  // Two different CORS policies in one app, chosen per request.
  //
  // Everything except the widget keeps the strict rule above: a fixed origin
  // allowlist with credentials on, because the seller dashboard sends the
  // httpOnly refresh cookie.
  //
  // `/widget/*` cannot work that way — it is called from thousands of merchant
  // websites whose addresses we only learn from the seller's settings, and a
  // preflight arrives before we know which seller is asking (the embed key is in
  // the POST body, not the OPTIONS request). So it reflects whatever origin asks
  // and turns credentials OFF.
  //
  // That is not a hole. Reflecting an origin only allows a browser to *read a
  // response it would have received anyway*; it grants no authority. The real
  // gate is inside the handler, which refuses any origin the seller hasn't
  // listed. Credentials must stay off: reflect-any + credentials would let any
  // site make authenticated calls as a logged-in seller.
  await app.register(fastifyCors, {
    delegator: (req, done) => {
      if (req.url?.startsWith('/widget')) {
        done(null, {
          origin: true,
          credentials: false,
          methods: ['GET', 'POST', 'OPTIONS'],
          allowedHeaders: ['Content-Type', 'Authorization'],
          maxAge: 600,
        });
        return;
      }
      done(null, { origin: allowedOrigins, credentials: true });
    },
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  app.useGlobalFilters(new GlobalExceptionFilter());

  app.enableShutdownHooks(); // graceful SIGTERM for Cloud Run

  const port = config.get('PORT', { infer: true });

  await app.listen(port, '0.0.0.0');
  // Surface the URL Cloud Run / local will hit
  console.log(`✓ Backend listening on port ${port}`);
}

bootstrap().catch((err) => {
  console.error('Fatal bootstrap error', err);
  process.exit(1);
});
