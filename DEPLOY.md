# Backend deployment — Railway (service + Postgres + Redis)

The backend runs as a single **Railway** service (built from `backend/Dockerfile`)
talking to a **Railway-managed Postgres** instance and a **Railway-managed Redis**
instance in the same project, over Railway's private network. Config + secrets
live in the service's **Variables** (Railway encrypts them at rest — there is no
separate secret store like GCP Secret Manager).

> **Why Railway (decided 2026-06-22).** Cost. The operator has a $5 Railway credit
> and can't justify paid Postgres/Redis (Upstash, Neon) at the pilot stage. Railway
> bundles compute + Postgres + Redis in one project at the lowest entry cost, so it
> won the pilot host. (Previously planned for Google Cloud Run + Cloud SQL +
> Memorystore — that path is dropped; see git history if you ever need it back.)
> Frontend stays on **Cloudflare Workers** (separate, see `whatsapp-smart-assist`).

This doc is the checklist; the code in `Dockerfile`, `src/health.controller.ts`,
`src/common/logger/json-logger.ts`, and `src/common/config/env.validation.ts` is
already production-shaped.

---

## 1. Create the project + data services

In the Railway dashboard:

1. **New Project** → **Deploy from GitHub repo** → pick this repo.
2. Add **Postgres**: `+ New` (or `cmd/ctrl + K`) → **Database → Add PostgreSQL**.
3. Add **Redis**: `+ New` → **Database → Add Redis**.

You now have three services in one project: the backend, Postgres, and Redis.
They talk over Railway's **private network** (no public egress, lower latency).

---

## 2. Configure the backend service

Open the backend service → **Settings**:

- **Root Directory:** `backend` — this is a monorepo; Railway must build from the
  `backend/` folder. With a Dockerfile present there, Railway auto-detects and
  builds it (no Nixpacks).
- **Start command:** leave empty — the `Dockerfile` `CMD` (`node dist/main.js`)
  is used.
- **Port:** none needed. Railway injects `PORT`; the app already reads it
  (`config.get('PORT')`) and binds `0.0.0.0` in `main.ts`. **Do not hardcode `PORT`.**
- **Networking → Public Networking:** generate a domain (or map a custom one — §6).

---

## 3. Variables (env + secrets)

Set these on the **backend service → Variables**. `DATABASE_URL` and `REDIS_URL`
use Railway **reference variables** so they always point at the managed services'
private URLs:

```
DATABASE_URL = ${{Postgres.DATABASE_URL}}
REDIS_URL    = ${{Redis.REDIS_URL}}
```

Everything else (secrets + config). Generate the crypto values locally
(`openssl rand -hex 64`, `openssl rand -base64 32`):

| Variable | Value / source |
|---|---|
| `NODE_ENV` | `production` |
| `FRONTEND_URL` | `https://agentic-employee.org` (the Cloudflare frontend; **must be https**) |
| `COOKIE_DOMAIN` | `.agentic-employee.org` (so the auth cookie is shared with the frontend — requires the API on a subdomain, see §6) |
| `COOKIE_SAMESITE` | `none` |
| `COOKIE_SECURE` | `true` |
| `JWT_SECRET` | `openssl rand -hex 64` |
| `JWT_REFRESH_SECRET` | `openssl rand -hex 64` |
| `JWT_ACCESS_TTL` | `15m` |
| `JWT_REFRESH_TTL` | `7d` |
| `ENCRYPTION_KEY` | `openssl rand -base64 32` (must decode to exactly 32 bytes) |
| `META_APP_ID` | Meta App → Settings → Basic |
| `META_APP_SECRET` | Meta App → Settings → Basic |
| `META_VERIFY_TOKEN` | A random string you pick; same value in the Meta webhook config |
| `META_API_VERSION` | `v25.0` |
| `FLUTTERWAVE_SECRET_KEY` | Flutterwave Dashboard → Settings → API (live key) |
| `FLUTTERWAVE_WEBHOOK_HASH` | Same string set in Flutterwave → Webhooks → Secret Hash |
| `AWS_REGION` | e.g. `us-east-1` |
| `BEDROCK_MODEL_ID` | `us.anthropic.claude-haiku-4-5-20251001-v1:0` |
| `AWS_BEARER_TOKEN_BEDROCK` | AWS Bedrock bearer token (Claude) |
| `RESEND_API_KEY` | Resend → API Keys (https://resend.com/api-keys) |
| `EMAIL_FROM` | Sender on your Resend-verified domain, e.g. `Agentic Employee <noreply@onboarding.agentic-employee.org>` |
| `GOOGLE_OAUTH_CLIENT_ID` | Google Cloud → Credentials (Sheets/Drive) |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Google Cloud → Credentials |
| `GOOGLE_OAUTH_REDIRECT_URI` | `https://api.agentic-employee.org/inventory/connect/google-sheets/callback` |
| `TERMINAL_AFRICA_SECRET_KEY` | Terminal Africa live API key |
| `PLATFORM_REVENUE_SHARE_PERCENT` | `5` |
| `SETUP_FEE_NGN` | `25000` |
| `SETUP_FEE_USD` | `149` |
| `SETUP_FEE_WAIVED` | `false` |

> **Boot-time validation.** `validateEnv` (`src/common/config/env.validation.ts`)
> fails fast if a production-required key is missing (Meta, Flutterwave, AWS
> Bedrock, `RESEND_API_KEY`, `EMAIL_FROM`, `COOKIE_DOMAIN`, https `FRONTEND_URL`).
> If the first deploy refuses to start, the log lists exactly what's missing.

---

## 4. Migrations — `prisma migrate deploy`

`migrate dev` is **not** for production. Run `migrate deploy` against the live DB.

**Recommended — Pre-deploy command.** Backend service → **Settings → Deploy →
Pre-deploy Command**:

```
pnpm exec prisma migrate deploy
```

Railway runs this against the live `DATABASE_URL` before each new deployment goes
live, so the schema is always migrated before traffic shifts.

**Manual fallback (first deploy / one-off)** with the Railway CLI:

```bash
railway link            # select the project
railway run --service <backend> pnpm exec prisma migrate deploy
```

---

## 5. Cost note ($5 credit)

The backend is **webhook-driven**, so it must stay always-on — **do NOT enable
Railway's app "Serverless"/sleep on the backend**, or inbound Meta/Flutterwave
webhooks will be missed while it's asleep. A 24/7 backend + Postgres + Redis will
steadily consume the $5 credit; watch **Project → Usage**. If you need to stretch
the credit, the safe levers are smaller instance sizes and pausing the project
when not piloting — not sleeping the webhook service.

---

## 6. Custom domain + HTTPS

Put the API on a subdomain of the frontend's root so the auth cookie
(`COOKIE_DOMAIN=.agentic-employee.org`) is shared:

1. Backend service → **Settings → Networking → Custom Domain** → add
   `api.agentic-employee.org`.
2. Add the **CNAME** Railway shows to your DNS. HTTPS is provisioned automatically.

(If you skip the custom domain and use the `*.up.railway.app` URL, auth still works
with `SameSite=none; Secure`, but set `COOKIE_DOMAIN` to that Railway host instead —
the two-root-domain split is messier, so the subdomain is recommended.)

---

## 7. Post-deploy webhook URLs

Once the API is reachable at `https://api.agentic-employee.org`:

- **Flutterwave** → Dashboard → Settings → Webhooks → URL
  `https://api.agentic-employee.org/webhook/payments/flutterwave`; paste the same
  string into "Secret Hash" as `FLUTTERWAVE_WEBHOOK_HASH`.
- **Meta** (once App Review / Tech Provider land) → webhook URL
  `https://api.agentic-employee.org/webhook/whatsapp`, verify token =
  `META_VERIFY_TOKEN`.
- **Google OAuth** → Cloud Console → Credentials → add redirect URI
  `https://api.agentic-employee.org/inventory/connect/google-sheets/callback`.

---

## 8. Smoke tests

```bash
API=https://api.agentic-employee.org

curl -s $API/health
# Expect: {"status":"ok","db":"ok","redis":"ok","uptimeSeconds":...}

curl -s -o /dev/null -w "%{http_code}\n" "$API/payments/banks?country=NG"
# Expect: 401 (auth-required is wired — anonymous access rejected)

curl -s -o /dev/null -w "%{http_code}\n" $API/auth/login -X POST \
  -H "Content-Type: application/json" \
  -d '{"email":"<owner>","password":"<wrong>"}'
# Expect: 401 (Invalid credentials)
```

---

## 9. Rollback

Railway keeps every deployment. Backend service → **Deployments** → open a previous
successful deployment → **Redeploy**. (Variables changes also create a new
deployment you can roll back from.)

---

## 10. Observability

`src/common/logger/json-logger.ts` emits structured JSON in production — view it in
the service's **Logs** tab (filter by `severity`). For alerting beyond Railway's
built-in logs, ship logs to an external sink later; not required for the pilot.

---

## 11. Tech Provider + Meta Verification reminder

Before customer chat traffic flows at scale, two Meta-side items must clear (see
`nextSteps.md` and `docs/meta-verification-screen-recording-script.md`):

1. **App Review / Advanced Access** for `whatsapp_business_messaging`,
   `whatsapp_business_management`, `business_management`, `public_profile`.
2. **Business Verification** — sellers stay capped at 250 unique-contact
   conversations/24h until verified.

Neither blocks the Railway deploy; both gate going beyond pilot scale.
