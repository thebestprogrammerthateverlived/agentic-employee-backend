# syntax=docker/dockerfile:1.7
#
# Multi-stage build for Cloud Run.
#
# Layout:
#   deps     -> install dev+prod deps with frozen lockfile, scripts disabled
#   build    -> prisma generate + nest build (uses dev deps)
#   prod-deps-> production-only install for the smallest runtime node_modules
#   runtime  -> alpine + just dist/, prisma/, prod node_modules, non-root user
#
# Cold-start friendly: Prisma 7 is Rust-free so no engine binary to copy and no
# `postinstall` download. The final image is ~150MB.
#
# Cloud Run injects PORT at runtime — the app reads it from env and binds to
# 0.0.0.0 (see src/main.ts). No HEALTHCHECK directive: Cloud Run does its own
# HTTP probe to PORT, and we expose a real /health endpoint backed by DB+Redis
# pings for the load-balancer/uptime checks.

# ---------- deps: install with scripts disabled ----------
FROM node:22.12-alpine AS deps
# Upgrade corepack to fix pnpm registry key rotation issue, then enable + pin.
RUN npm install -g corepack@latest && corepack enable && corepack prepare pnpm@10.14.0 --activate
WORKDIR /app
# Copy only manifests first so install layers cache when src changes.
COPY package.json pnpm-lock.yaml .npmrc ./
# --frozen-lockfile + ignore-scripts (from .npmrc) is the Shai-Hulud defense.
RUN pnpm install --frozen-lockfile

# ---------- build: prisma generate + nest build ----------
FROM node:22.12-alpine AS build
RUN npm install -g corepack@latest && corepack enable && corepack prepare pnpm@10.14.0 --activate
WORKDIR /app
ENV NODE_ENV=development
COPY --from=deps /app/node_modules ./node_modules
# Bring in only what's needed to build (schema for prisma generate, source for
# nest build, tsconfig + nest-cli config). .dockerignore already excludes the
# usual junk; this `COPY . .` is fine because .dockerignore is the gate.
COPY . .
# Prisma 7 is Rust-free — `prisma generate` is a pure-TS codegen step that
# writes to src/generated/prisma per the schema's `output`. Run before build
# so nest build's tsc sees the generated client.
RUN pnpm prisma generate
RUN pnpm build

# ---------- prod-deps: production-only install for runtime ----------
FROM node:22.12-alpine AS prod-deps
RUN npm install -g corepack@latest && corepack enable && corepack prepare pnpm@10.14.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml .npmrc ./
RUN pnpm install --frozen-lockfile --prod

# ---------- runtime: minimal alpine image ----------
FROM node:22.12-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
# PORT is provided by Cloud Run; default to 3000 for local `docker run`.
ENV PORT=3000

# Non-root user. node:alpine ships with a `node` user (uid 1000); use it
# directly — no need to addgroup/adduser and create a second uid.
# Cloud Run honors USER and runs the container as that uid.

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# Migrations stay in the image so the deploy job can run
# `prisma migrate deploy` against prod DATABASE_URL without a separate artifact.
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./prisma.config.ts
COPY --from=build --chown=node:node /app/package.json ./package.json
# Prisma 7 generated client is pure TS; tsc has already emitted it into dist/.
# No node_modules/.prisma copy step — that was a Prisma-5/Rust-engine artifact.

USER node
EXPOSE 3000
# tsconfig has rootDir: src, so the entry is dist/main.js (NOT dist/src/main.js).
# Matches the `start` script in package.json and the verified boot path.
CMD ["node", "dist/main.js"]
