# Backend deployment — Cloud Run + Cloud SQL + Memorystore

The backend ships as a single Cloud Run service that talks to a Cloud SQL Postgres instance and a Memorystore Redis instance over a Serverless VPC connector. Static config goes in env vars; secrets go in **Secret Manager** and are mounted into the service at deploy time.

This doc is the checklist; the code in `Dockerfile`, `src/health.controller.ts`, `src/common/logger/json-logger.ts`, and `src/common/config/env.validation.ts` is already production-shaped for this target.

---

## 1. One-time GCP setup

Pick a region close to your customers (Lagos sellers → `europe-west1` is a sensible default until Africa Cloud SQL regions open up; lower latency than us-central).

```bash
PROJECT=<your-project-id>
REGION=europe-west1

gcloud config set project $PROJECT

# Enable APIs
gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  redis.googleapis.com \
  vpcaccess.googleapis.com \
  secretmanager.googleapis.com \
  cloudbuild.googleapis.com \
  logging.googleapis.com
```

### Cloud SQL Postgres

```bash
gcloud sql instances create whatsapp-agent-pg \
  --database-version=POSTGRES_16 \
  --region=$REGION \
  --tier=db-custom-1-3840 \
  --storage-size=10GB --storage-type=SSD \
  --backup --enable-point-in-time-recovery \
  --network=default

gcloud sql databases create whatsapp_agent --instance=whatsapp-agent-pg
gcloud sql users create whatsapp_agent_app --instance=whatsapp-agent-pg --password=<strong-password>
```

### Memorystore Redis

```bash
gcloud redis instances create whatsapp-agent-redis \
  --size=1 --region=$REGION --tier=basic \
  --redis-version=redis_7_2 \
  --network=default
```

### Serverless VPC connector

Cloud Run needs this to reach Memorystore (private IP) and Cloud SQL Auth Proxy. Pick a `/28` outside any existing subnet in `default`.

```bash
gcloud compute networks vpc-access connectors create whatsapp-vpc \
  --region=$REGION \
  --range=10.8.0.0/28 \
  --min-instances=2 --max-instances=3
```

### Runtime service account

Least-privilege identity that the Cloud Run service runs as.

```bash
gcloud iam service-accounts create cloud-run-runtime \
  --display-name="Cloud Run runtime"

SA=cloud-run-runtime@$PROJECT.iam.gserviceaccount.com

for role in \
  roles/cloudsql.client \
  roles/redis.viewer \
  roles/secretmanager.secretAccessor \
  roles/logging.logWriter
do
  gcloud projects add-iam-policy-binding $PROJECT \
    --member="serviceAccount:$SA" --role="$role"
done
```

---

## 2. Secrets — Secret Manager

Every sensitive value lives here, never in env vars or in the repo. Create one secret per value; deploys reference `SECRET_NAME:latest`.

| Secret | Source |
|---|---|
| `JWT_SECRET` | `openssl rand -hex 64` |
| `JWT_REFRESH_SECRET` | `openssl rand -hex 64` |
| `ENCRYPTION_KEY` | `openssl rand -base64 32` (AES-256, 32 bytes) |
| `META_APP_SECRET` | Meta App → Settings → Basic |
| `META_VERIFY_TOKEN` | A random string you pick; same value in the Meta webhook config |
| `FLUTTERWAVE_SECRET_KEY` | Flutterwave Dashboard → Settings → API (live key) |
| `FLUTTERWAVE_WEBHOOK_HASH` | Same string you set in Flutterwave → Settings → Webhooks → Secret Hash |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Google Cloud → APIs & Services → Credentials |
| `AWS_BEARER_TOKEN_BEDROCK` | AWS Bedrock API key (bearer token for Claude Haiku) |
| `TERMINAL_AFRICA_SECRET_KEY` | Terminal Africa live API key (shipping) |
| `EMAIL_SMTP_PASS` | Gmail App Password |
| `DATABASE_URL` | See §3 |
| `REDIS_URL` | See §3 |

Create each:

```bash
echo -n "<value>" | gcloud secrets create JWT_SECRET --data-file=-
# ...repeat for each secret. Use --replication-policy=automatic for new secrets if prompted.
```

Non-sensitive vars (NODE_ENV, PORT, FRONTEND_URL, COOKIE_*, EMAIL_SMTP_HOST/PORT/USER/FROM, META_APP_ID, META_API_VERSION, GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_REDIRECT_URI, PLATFORM_REVENUE_SHARE_PERCENT, SETUP_FEE_*, etc.) stay in plain `--set-env-vars`.

---

## 3. Connection strings

**`DATABASE_URL`** — Cloud SQL via the Unix socket the Cloud SQL connector mounts at `/cloudsql`:

```
postgresql://whatsapp_agent_app:<password>@/whatsapp_agent?host=/cloudsql/<PROJECT>:<REGION>:whatsapp-agent-pg
```

(The `--add-cloudsql-instances` flag on `gcloud run deploy` is what mounts that socket.)

**`REDIS_URL`** — Memorystore is reached over the VPC connector:

```bash
gcloud redis instances describe whatsapp-agent-redis --region=$REGION --format="value(host,port)"
# -> e.g. 10.123.45.67  6379
```

```
redis://10.123.45.67:6379
```

Store both as Secret Manager secrets (sensitive — the DB password is in the URL).

---

## 4. Deploy

From the repo root:

```bash
gcloud run deploy whatsapp-agent-backend \
  --source backend \
  --region $REGION \
  --service-account $SA \
  --add-cloudsql-instances $PROJECT:$REGION:whatsapp-agent-pg \
  --vpc-connector whatsapp-vpc --vpc-egress private-ranges-only \
  --min-instances 0 --max-instances 5 \
  --memory 512Mi --cpu 1 \
  --set-env-vars "NODE_ENV=production" \
  --set-env-vars "PORT=3000" \
  --set-env-vars "FRONTEND_URL=https://<your-frontend-domain>" \
  --set-env-vars "COOKIE_DOMAIN=.<your-root-domain>" \
  --set-env-vars "COOKIE_SAMESITE=none" \
  --set-env-vars "COOKIE_SECURE=true" \
  --set-env-vars "JWT_ACCESS_TTL=15m" \
  --set-env-vars "JWT_REFRESH_TTL=7d" \
  --set-env-vars "META_API_VERSION=v25.0" \
  --set-env-vars "META_APP_ID=<id>" \
  --set-env-vars "EMAIL_SMTP_HOST=smtp.gmail.com" \
  --set-env-vars "EMAIL_SMTP_PORT=465" \
  --set-env-vars "EMAIL_SMTP_SECURE=true" \
  --set-env-vars "EMAIL_SMTP_USER=<gmail-address>" \
  --set-env-vars "EMAIL_FROM=<from-address>" \
  --set-env-vars "PLATFORM_REVENUE_SHARE_PERCENT=5" \
  --set-env-vars "SETUP_FEE_NGN=25000" \
  --set-env-vars "SETUP_FEE_USD=149" \
  --set-env-vars "SETUP_FEE_WAIVED=false" \
  --set-env-vars "AWS_REGION=us-east-1" \
  --set-env-vars "BEDROCK_MODEL_ID=us.anthropic.claude-haiku-4-5-20251001-v1:0" \
  --set-env-vars "GOOGLE_OAUTH_CLIENT_ID=<oauth-client-id>" \
  --set-env-vars "GOOGLE_OAUTH_REDIRECT_URI=https://<api-domain>/inventory/connect/google-sheets/callback" \
  --set-secrets "JWT_SECRET=JWT_SECRET:latest" \
  --set-secrets "JWT_REFRESH_SECRET=JWT_REFRESH_SECRET:latest" \
  --set-secrets "ENCRYPTION_KEY=ENCRYPTION_KEY:latest" \
  --set-secrets "META_APP_SECRET=META_APP_SECRET:latest" \
  --set-secrets "META_VERIFY_TOKEN=META_VERIFY_TOKEN:latest" \
  --set-secrets "FLUTTERWAVE_SECRET_KEY=FLUTTERWAVE_SECRET_KEY:latest" \
  --set-secrets "FLUTTERWAVE_WEBHOOK_HASH=FLUTTERWAVE_WEBHOOK_HASH:latest" \
  --set-secrets "GOOGLE_OAUTH_CLIENT_SECRET=GOOGLE_OAUTH_CLIENT_SECRET:latest" \
  --set-secrets "AWS_BEARER_TOKEN_BEDROCK=AWS_BEARER_TOKEN_BEDROCK:latest" \
  --set-secrets "TERMINAL_AFRICA_SECRET_KEY=TERMINAL_AFRICA_SECRET_KEY:latest" \
  --set-secrets "EMAIL_SMTP_PASS=EMAIL_SMTP_PASS:latest" \
  --set-secrets "DATABASE_URL=DATABASE_URL:latest" \
  --set-secrets "REDIS_URL=REDIS_URL:latest" \
  --allow-unauthenticated
```

Cloud Run auto-injects `PORT`; setting it explicitly is a no-op but keeps the local `.env` and prod parity readable.

**Production env validation.** `validateEnv` in `src/common/config/env.validation.ts` fails fast at boot if any production-required key is missing (Meta, Flutterwave, Google Gemini, Email, `COOKIE_DOMAIN`). If your first deploy refuses to start, the log will list the missing keys explicitly.

---

## 5. Migrations — `prisma migrate deploy`

`migrate dev` is **not** for production. Use `migrate deploy` against the live DB. Two paths:

**A. One-shot Cloud Run Job (clean).**

```bash
gcloud run jobs create whatsapp-agent-migrate \
  --image $REGION-docker.pkg.dev/$PROJECT/cloud-run-source-deploy/whatsapp-agent-backend:latest \
  --region $REGION \
  --service-account $SA \
  --add-cloudsql-instances $PROJECT:$REGION:whatsapp-agent-pg \
  --set-secrets DATABASE_URL=DATABASE_URL:latest \
  --command "npx" --args "prisma,migrate,deploy"

gcloud run jobs execute whatsapp-agent-migrate --region $REGION --wait
```

**B. Local one-off (good for first deploy).**

With Cloud SQL Auth Proxy:

```bash
cloud-sql-proxy $PROJECT:$REGION:whatsapp-agent-pg &
DATABASE_URL="postgresql://whatsapp_agent_app:<pw>@localhost:5432/whatsapp_agent" \
  pnpm -C backend exec prisma migrate deploy
```

Run migrations **before** routing live traffic to a revision whose schema would crash on the old DB.

---

## 6. Custom domain + HTTPS

```bash
gcloud beta run domain-mappings create \
  --service whatsapp-agent-backend \
  --domain api.<your-root-domain> \
  --region $REGION
```

Add the DNS records Google prints. HTTPS provisioning is automatic.

---

## 7. Post-deploy webhook URLs

Once the service is reachable at `https://api.<root-domain>`, register webhooks with the providers:

- **Flutterwave** → Dashboard → Settings → Webhooks → URL `https://api.<root-domain>/webhook/payments/flutterwave` + paste the same string into "Secret Hash" as `FLUTTERWAVE_WEBHOOK_HASH`.
- **Meta** (once App Verification + Tech Provider enrolment land) → webhook URL `https://api.<root-domain>/webhook/whatsapp`, verify token = `META_VERIFY_TOKEN`.
- **Google OAuth** → Cloud Console → Credentials → your Web client → Authorized redirect URI must include `https://api.<root-domain>/inventory/connect/google-sheets/callback`. Add alongside the localhost one.

---

## 8. Smoke tests

```bash
API=https://api.<root-domain>

curl -s $API/health
# Expect: {"status":"ok","db":"ok","redis":"ok","uptimeSeconds":...}

curl -s -o /dev/null -w "%{http_code}\n" $API/payments/banks?country=NG
# Expect: 401 (auth-required is wired — anonymous access is rejected)

curl -s -o /dev/null -w "%{http_code}\n" $API/auth/login -X POST \
  -H "Content-Type: application/json" \
  -d '{"email":"<owner>","password":"<wrong>"}'
# Expect: 401 (Invalid credentials)
```

Sign a fake Flutterwave webhook and confirm `verif-hash` rejects it (should 403/401, not 500 thanks to the empty-body JSON parser fix).

---

## 9. Rollback

Every deploy creates a numbered revision. To shift traffic back:

```bash
gcloud run revisions list --service whatsapp-agent-backend --region $REGION
gcloud run services update-traffic whatsapp-agent-backend \
  --region $REGION --to-revisions whatsapp-agent-backend-00042-xyz=100
```

---

## 10. Observability

`src/common/logger/json-logger.ts` already emits structured JSON in production — Cloud Logging hoists `severity` automatically, so log-based metrics + alerts work without any extra log-router config.

Recommended starting alerts (create in **Logging → Log-based metrics → Create metric**, then **Monitoring → Alerting**):

- **Error rate** — `severity>=ERROR` log count per 5 min; page if > 10.
- **5xx rate** — Cloud Run built-in metric `run.googleapis.com/request_count` filtered by `response_code_class=5xx`; page if > 1% over 5 min.
- **Health degraded** — log filter `jsonPayload.message=~"Health probe.*failed"`; page on any match.

---

## 11. Tech Provider + Meta Verification reminder

Before customer chat traffic flows in volume, two Meta-side items must be cleared (see `nextSteps.md` and the WhatsApp Help Center):

1. **Tech Provider enrolment** (Meta requires ISVs to enrol by Dec 31, 2025 to keep offering WhatsApp). Without it, Embedded Signup for sellers is blocked.
2. **Business Verification** — sellers stay capped at 250 unique-contact conversations/24h until verified.

Neither blocks Cloud Run deploy; both gate going beyond pilot scale.
