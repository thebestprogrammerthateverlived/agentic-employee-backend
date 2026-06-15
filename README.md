# WhatsApp AI Agent — Backend

Multi-tenant WhatsApp AI agent platform. NestJS + Fastify + **Prisma 7 (Rust-free)** + LangGraph + BullMQ + Postgres + Redis. Deploys on Cloud Run with Cloud SQL.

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

Develop locally against Postgres + Redis in Docker, deploy to Cloud SQL + Upstash/Memorystore. Same code, just different connection strings in `.env`.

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

## Switching to Cloud SQL / Upstash / Memorystore

Production = same `pnpm start` command, different `DATABASE_URL` and `REDIS_URL`. See "Cloud SQL setup" and "Choosing Redis" below.

## What is the "tenant"?

In a multi-tenant SaaS, a **tenant = one paying customer of the platform** — for us, one Business (one small business owner with their own WhatsApp number, products, customers). The `TenantModule` exposes the API a Business uses to manage **their own** profile (business name, AI tone, greeting, FAQ, custom instructions for the AI agent).

Every database table has a `businessId` foreign key, and `JwtAuthGuard` resolves the current `businessId` from the JWT — so a Business can never see another Business's data. This is the "row-level multi-tenancy" pattern from §5.1 of `docs/backendImpl(1).md`. Invariant 9 ("no business sees another business's data") is enforced by always scoping queries by `businessId`.

## Choosing Redis: Upstash vs Memorystore

|                  | Upstash                                          | Memorystore (Basic)                   | Memorystore (Standard HA) |
| ---------------- | ------------------------------------------------ | ------------------------------------- | ------------------------- |
| Cost (1GB)       | $0/mo free tier (10k cmds/day) → pay-per-request | ~$30/mo flat                          | ~$60+/mo flat             |
| Setup            | Sign up → copy `REDIS_URL`                       | Needs Serverless VPC Access connector | Same + replica config     |
| Latency          | 5–50ms (global edge)                             | <1ms (same-region)                    | <1ms                      |
| Persistence      | RDB + AOF                                        | RDB optional                          | RDB + replication         |
| Cloud Run wiring | Just `REDIS_URL`                                 | VPC connector + private IP env var    | Same                      |

**Recommendation**: Upstash now, switch to Memorystore Standard once you have steady production traffic (>50 req/s) or need sub-5ms latency for BullMQ jobs.

- **Upstash URL**: `rediss://default:<password>@<endpoint>.upstash.io:6379`
- **Memorystore URL**: `redis://10.x.x.x:6379` (private IP, requires VPC connector at deploy time)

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

## Cloud SQL setup (one-time, in Google Cloud Console)

Your instance: `agenticemployee:europe-west3:agentic-employee-database`
(PostgreSQL 18, public IP `34.107.74.128`).

### Required changes BEFORE connecting

1. **Enable "Allow only SSL connections"**
   Console → SQL → your instance → Connections → Networking → enable
   _"Allow only SSL connections"_. The default ("Disabled") sends passwords in
   plaintext. This is non-negotiable for any real credentials.

2. **Create the application database and user**
   Connect to the default `postgres` DB via the Cloud SQL console's
   "Open in Cloud Shell" or `gcloud sql connect`, then:

   ```sql
   CREATE DATABASE whatsapp_agent;
   CREATE USER whatsapp_agent_app WITH PASSWORD 'replace-with-output-of-openssl-rand-base64-32';
   GRANT ALL PRIVILEGES ON DATABASE whatsapp_agent TO whatsapp_agent_app;

   \c whatsapp_agent
   GRANT ALL ON SCHEMA public TO whatsapp_agent_app;
   ```

3. **Enable Cloud SQL Admin API**
   ```bash
   gcloud services enable sqladmin.googleapis.com
   ```

### Local development — Cloud SQL Auth Proxy

```bash
# Download the proxy (Windows x64 example):
curl -o cloud-sql-proxy.exe https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v2.13.0/cloud-sql-proxy-x64.exe

# Authenticate once:
gcloud auth application-default login

# Run the proxy (separate terminal, leave running):
./cloud-sql-proxy.exe --port 5432 agenticemployee:europe-west3:agentic-employee-database
```

Then in `.env`:

```
DATABASE_URL=postgresql://whatsapp_agent_app:STRONG_PW@localhost:5432/whatsapp_agent?schema=public&sslmode=disable
```

(`sslmode=disable` is correct here — the proxy itself encrypts the tunnel to
Google. SSL is enforced between proxy and Cloud SQL automatically.)

### Cloud Run deployment

```bash
# Build & push the image:
gcloud builds submit --tag gcr.io/agenticemployee/whatsapp-agent-backend

# Deploy with Cloud SQL Unix socket mount:
gcloud run deploy whatsapp-agent-backend \
  --image gcr.io/agenticemployee/whatsapp-agent-backend \
  --region europe-west3 \
  --add-cloudsql-instances agenticemployee:europe-west3:agentic-employee-database \
  --set-env-vars "NODE_ENV=production,PORT=3000" \
  --set-secrets "DATABASE_URL=DATABASE_URL:latest,REDIS_URL=REDIS_URL:latest,JWT_SECRET=JWT_SECRET:latest,JWT_REFRESH_SECRET=JWT_REFRESH_SECRET:latest,ENCRYPTION_KEY=ENCRYPTION_KEY:latest" \
  --min-instances 1
```

On Cloud Run, `DATABASE_URL` uses the auto-mounted Unix socket:

```
postgresql://whatsapp_agent_app:STRONG_PW@/whatsapp_agent?host=/cloudsql/agenticemployee:europe-west3:agentic-employee-database&schema=public
```

Store secrets in **Secret Manager**, not as plaintext env vars:

```bash
echo -n "postgresql://..." | gcloud secrets create DATABASE_URL --data-file=-
echo -n "$(openssl rand -base64 48)" | gcloud secrets create JWT_SECRET --data-file=-
# etc.
```

## API endpoints (P0 + P1 + P2)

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

If all of those pass, P2 is verified per the §14 checklist. The "a reply sends" criterion requires real Meta credentials + a public webhook URL (ngrok / Cloud Run) — defer that to P12 deploy unless you want to wire ngrok now.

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
