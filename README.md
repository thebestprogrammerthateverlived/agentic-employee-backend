# WhatsApp AI Agent — Backend

Multi-tenant WhatsApp AI agent platform. NestJS + Fastify + **Prisma 7 (Rust-free)** + LangGraph + BullMQ + Postgres + Redis. Deploys on **AWS Lightsail** (Docker Compose: app + Postgres + Redis + Caddy).

See `../docs/backendImpl(1).md` for the full build plan (phases P0–P12) and
`../docs/system-design-diagrams.md` for the architecture diagrams.

## Current state — P0 + P1 complete

- ✅ **P0 Bootstrap**: NestJS+Fastify (TS strict), `EncryptionService` (AES-256-GCM),
  `PrismaService`, `RedisService`, env validation (fails boot on missing/short
  secrets), raw-body plugin for webhook signatures, global exception filter,
  graceful shutdown.
- ✅ **P1 Schema + Auth + Tenant**: Full Prisma schema from §7 of backendImpl,
  pg_trgm extension + GIN indexes migration, `AuthModule` (register/login/refresh
  with JWT access + refresh), one Organization per Business at register,
  `TenantModule` (profile + AI config).

## Quick start (local dev, ~5 minutes)

Develop locally against Postgres + Redis in Docker, deploy to **Lightsail** (self-managed Postgres + Redis via docker-compose). Same code, just different connection strings in `.env`.

### 1. Prerequisites

- Node.js 22.x
- pnpm 10.x (`corepack enable && corepack prepare pnpm@10.14.0 --activate`)
- Docker Desktop (for local Postgres + Redis)

### 2. Install + bootstrap

```powershell
cd backend
pnpm install
pnpm prisma generate     # .npmrc disables auto-postinstall; run it explicitly
pnpm setup:env           # generates .env with strong secrets + Docker defaults
```

### 3. Start local Postgres + Redis

```powershell
docker compose up -d     # starts whatsapp-agent-pg + whatsapp-agent-redis
```

### 4. Run migrations and start

```powershell
pnpm db:init        # creates a single init migration: extension + tables + GIN indexes
pnpm start:dev
# → ✓ Backend listening on port 3000
```

> The pg_trgm extension and the trigram GIN indexes on `Product.name/category/description` are declared in `schema.prisma` (via `@@index([field(ops: raw("gin_trgm_ops"))], type: Gin)`), so a single init migration creates everything. You can also run `pnpm prisma migrate dev --name init` directly; `db:init` is just an idempotent wrapper that also handles re-applies.

### 5. Verify

```powershell
curl http://localhost:3000/health
# → {"status":"ok","ts":"..."}
```

## Production deployment

Production = same `pnpm start` command, different `DATABASE_URL` and `REDIS_URL`. The backend deploys to **AWS Lightsail** (Docker Compose on a single instance). Full deployment guide is in **`docs/deployment-walkthrough.md`** (summary in **`DEPLOY.md`**).

## What is the "tenant"?

In a multi-tenant SaaS, a **tenant = one paying customer of the platform** — for us, one Business (one small business owner with their own WhatsApp number, products, customers). The `TenantModule` exposes the API a Business uses to manage **their own** profile (business name, AI tone, greeting, FAQ, custom instructions for the AI agent).

Every database table has a `businessId` foreign key, and `JwtAuthGuard` resolves the current `businessId` from the JWT — so a Business can never see another Business's data. This is the "row-level multi-tenancy" pattern from §5.1 of `docs/backendImpl(1).md`. Invariant 9 ("no business sees another business's data") is enforced by always scoping queries by `businessId`.

## Redis in production

Production Redis is a self-managed Redis 7 container on the same Lightsail instance, reached via Docker Compose's internal network (`redis://redis:6379`).

## Windows install troubleshooting

### `ERR_PNPM_EBUSY` during `pnpm install`

Almost always one of:

1. **OneDrive is syncing the project folder.** Your Desktop is OneDrive-synced by default on most Windows 11 setups, and OneDrive grabs file handles mid-install. Pause OneDrive sync (taskbar icon → Settings → Pause syncing → 2 hours), wipe and retry:

   ```powershell
   Remove-Item -Recurse -Force node_modules
   pnpm install
   ```

   Permanent fix: move the project out of `Desktop\` (e.g. `C:\dev\TheMercyOfGod\`), or right-click the project folder → "Always keep on this device" + exclude from OneDrive.

2. **Windows Defender real-time scan** is locking files. Add an exclusion: Settings → Privacy & security → Windows Security → Virus & threat protection → Manage settings → Exclusions → Add → Folder → `C:\Users\DELL\Desktop\TheMercyOfGod\backend\node_modules`.

3. **An IDE or file explorer is holding handles** in `node_modules`. Close VS Code / WebStorm / File Explorer windows showing the folder, retry.

This project's `.npmrc` already sets `node-linker=hoisted`, which uses an npm/yarn-style flat layout instead of pnpm's default symlinks — this alone avoids most Windows file-lock issues.

### `ERR_PNPM_NO_GLOBAL_BIN_DIR`

You don't need a global pnpm to use this project — the `packageManager` field in `package.json` pins pnpm 10.14.0 and Corepack will use it. If you do want to upgrade global pnpm:

```powershell
pnpm setup
# Restart the terminal so PNPM_HOME takes effect, then:
pnpm add -g pnpm
```

### `supertest` deprecation warning

Already fixed in `package.json` (bumped to 7.1.4). Re-run `pnpm install`.

## Postgres in production

Production Postgres is a self-managed Postgres 16 container on the same Lightsail instance, reached via Docker Compose's internal network. The deployment workflow uses the commit's SHA-tagged image for both migrations and the application. Migrations run with `docker compose run --rm -T --interactive=false app npx prisma migrate deploy`, with stdin redirected from `/dev/null` so Compose cannot consume the remaining deployment script. See the [Docker Compose run reference](https://github.com/docker/compose/blob/main/docs/reference/compose_run.md). After restart, the workflow verifies the running image, dependency health and protected Google routes. Secrets live in `~/agentemployee/.env` (`chmod 600`).

## API endpoints (P0 + P1 + P2)

### Onboarding enforcement and recovery

JWT-protected business APIs require the business owner's persisted email-verification flag.
Unverified owners receive HTTP 403 with `EMAIL_VERIFICATION_REQUIRED`; their session remains
valid. The verification endpoints, `GET /tenant/profile` and `POST /auth/me` remain accessible
after authentication so verification and session restoration cannot deadlock.

WhatsApp setup keeps saved authorizations resumable until required connection and activation
state writes succeed, including failed finalizations created by older releases. A new signup
code starts a new authorization; popup cancellation cannot overwrite an older saved token.

Meta enforces its own onboarding quota. The optional `WHATSAPP_ONBOARDING_WEEKLY_LIMIT`
setting is a separate local operational cap; its default `0` disables the additional cap.
The old `platform:meta_verified` Redis flag is no longer used to infer approval or quota.
Do not assume App Review alone raises Meta's quota: see
[Meta's onboarding limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/overview/).

Run focused onboarding regressions with:

```powershell
pnpm test -- --config test/jest-onboarding.config.cjs --runInBand
```

### Endpoint reference

| Method  | Path                | Auth          | Purpose                                       |
| ------- | ------------------- | ------------- | --------------------------------------------- |
| `GET`   | `/health`           | –             | Liveness probe                                |
| `POST`  | `/auth/register`    | –             | Create Business + Organization, return tokens |
| `POST`  | `/auth/login`       | –             | Email + password → tokens                     |
| `POST`  | `/auth/refresh`     | refresh token | Issue new access + refresh tokens             |
| `POST`  | `/auth/me`          | Bearer        | Echo authenticated identity                   |
| `GET`   | `/tenant/profile`   | Bearer        | Full business profile                         |
| `PATCH` | `/tenant/profile`   | Bearer        | Update AI config (tone, greeting, FAQ, etc.)  |
| `GET`   | `/webhook/whatsapp` | –             | Meta `hub.challenge` echo (verify token)      |
| `POST`  | `/webhook/whatsapp` | HMAC          | Inbound message receiver (signature-guarded)  |

## Verifying P2 locally

The `WhatsappSignatureGuard` requires a signed POST body. Use the bundled helper:

```powershell
# 1. Add Meta test values to .env (anything that satisfies the validators):
#    META_APP_SECRET=local_dev_app_secret_at_least_20_chars
#    META_VERIFY_TOKEN=local_dev_verify_token
#    PLATFORM_CONTROL_PHONE_NUMBER_ID=999000111222   (optional; flags control surface)

# 2. Start the server
pnpm start:dev

# In a second terminal:

# 3. Test the verify endpoint (Meta's setup challenge)
curl "http://localhost:3000/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=local_dev_verify_token&hub.challenge=1234"
# → 1234

# 4. Test inbound with a signed body (curveballs #1, #3)
pnpm test:webhook
# → ✓ Webhook accepted, signature valid, replied within 5s
# (Server log: "Inbound for unknown phone_number_id=... — ignoring"
#  because no Business yet owns that phone_number_id.)

# 5. Test tenant routing (curveball #4). First connect a phone_number_id to
#    the registered business via Prisma Studio or psql:
pnpm prisma studio
# Set Business.whatsappPhoneNumberId = "123456789012345" on a registered row.

# Then re-run; this time the message persists to Message/Conversation:
pnpm test:webhook 123456789012345 2348012345678 "do you have nike air force"
# → check the message lands in DB:
docker exec whatsapp-agent-pg psql -U whatsapp_agent_app -d whatsapp_agent -c "SELECT id, content, \"whatsappMessageId\" FROM \"Message\" ORDER BY \"createdAt\" DESC LIMIT 3;"

# 6. Test dedup (curveball #2) — re-run with the same message id:
# (The test script generates a fresh id each run, so to test dedup edit it to
#  reuse one wamid, OR send the same payload twice via the same script run.)

# 7. Test control routing (curveball #37) — send to the control phone_number_id:
pnpm test:webhook 999000111222 2348012345678 "hi platform"
# → Server log: "[control] msg id=... (P4 will route)"

# 8. Test signature failure (curveball #1, fail-closed)
curl -X POST http://localhost:3000/webhook/whatsapp `
  -H "Content-Type: application/json" `
  -H "X-Hub-Signature-256: sha256=wrong" `
  -d "{\"object\":\"whatsapp_business_account\",\"entry\":[]}"
# → 401 Unauthorized
```

If all of those pass, P2 is verified per the §14 checklist. The "a reply sends" criterion requires real Meta credentials + a public webhook URL (ngrok / the Lightsail deploy) — defer that to deploy unless you want to wire ngrok now.

## Supply-chain security

- `.npmrc` disables lifecycle scripts (`ignore-scripts=true`)
- **Prisma 7 has no `postinstall` engine download** — eliminates that supply-chain surface entirely. (Prisma 5/6 fetched a Rust query engine binary from Prisma's CDN on every install — we moved off that.)
- `node-linker=hoisted` (Windows reliability) — bypasses pnpm's default symlink layout that breaks under OneDrive sync
- `minimum-release-age=1440` (~24h) blocks freshly-published versions
- All dependency versions are exact-pinned (no `^`/`~`)
- `pnpm audit:deps` diffs `pnpm-lock.yaml` against the Shai-Hulud IoC list and
  exits non-zero on any match — run before each commit and in CI

## Verification — what should work right now

```bash
# 1. Boot
pnpm start:dev
# → "✓ Backend listening on port 3000"

# 2. Health
curl http://localhost:3000/health
# → {"status":"ok","ts":"..."}

# 3. Register
curl -X POST http://localhost:3000/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"owner@example.com","password":"a-strong-password-12c","ownerName":"Jane","businessName":"Jane Stores","ownerPhone":"+2348012345678"}'
# → {"businessId":"...","accessToken":"...","refreshToken":"..."}

# 4. Get profile (use accessToken from above)
curl http://localhost:3000/tenant/profile \
  -H "Authorization: Bearer <accessToken>"
# → {"id":"...","businessName":"Jane Stores",...}

# 5. Confirm pg_trgm is present
psql $DATABASE_URL -c "SELECT extname FROM pg_extension WHERE extname='pg_trgm';"
# → pg_trgm
```

If all five pass, P0 and P1 are verified per the checklist in §14 of
`docs/backendImpl(1).md`. P2 (WhatsApp Gateway) is next.

## Branches and production releases

Use `develop` for local testing and ongoing changes. Merge reviewed commits into
`main` to release. The deployment workflow publishes the GHCR image and deploys
to Lightsail only from `main`, including manually dispatched runs.

The focused Google Picker and production-error privacy checks are:

```bash
pnpm test -- --config test/jest-google-picker.config.cjs --runInBand
pnpm build
```

Production cookies remain Secure on the production domain. Localhost uses a
host-only cookie; local `.env` files must never be copied over the server's env.
Google connection requires the server's `GOOGLE_OAUTH_CLIENT_ID`,
`GOOGLE_OAUTH_CLIENT_SECRET`, and HTTPS `GOOGLE_OAUTH_REDIRECT_URI`; browser Picker
configuration belongs in the frontend build environment.

A `develop` branch does not create a hosted staging service or database.
