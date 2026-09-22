# Backend deployment

> **Superseded (2026-09-15).** The backend moved from Railway to **AWS Lightsail**.
> The authoritative deployment guide is now **`docs/deployment-walkthrough.md`**.
>
> **Quick reference:**
> - Domain: `https://api.agentic-employee.org`
> - Instance: Lightsail `agentemployee-backend`, us-east-1, static IP `3.91.138.145`
> - Stack: Docker Compose (NestJS app + Postgres 16 + Redis 7 + Caddy)
> - Deploy: SSH in, `git pull`, `docker compose build app`, `docker compose run --rm app npx prisma migrate deploy`, `docker compose up -d`
> - Secrets: `~/agentemployee/.env` (`chmod 600`)
> - TLS: Caddy (auto Let's Encrypt, zero config)
> - Backups: Lightsail daily auto-snapshots + optional pg_dump cron
