#!/usr/bin/env node
// One-shot bootstrap: generate strong secrets, write backend/.env from .env.example
// with sensible local-Docker defaults filled in. Refuses to overwrite an
// existing .env (safety: never clobber real secrets).
//
// Usage: pnpm setup:env

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const envPath = resolve(process.cwd(), '.env');
const examplePath = resolve(process.cwd(), '.env.example');

if (existsSync(envPath)) {
  console.error(
    '✗ .env already exists. Refusing to overwrite. Delete it first if you really want to regenerate.',
  );
  process.exit(1);
}
if (!existsSync(examplePath)) {
  console.error('✗ .env.example missing — run from backend/');
  process.exit(1);
}

const b64 = (n) => randomBytes(n).toString('base64');

const defaults = {
  NODE_ENV: 'development',
  PORT: '3000',
  // Matches docker-compose.yml — change the password there too if you change it here.
  DATABASE_URL:
    'postgresql://whatsapp_agent_app:dev_password_change_me@localhost:5432/whatsapp_agent?schema=public&sslmode=disable',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: b64(48),
  JWT_REFRESH_SECRET: b64(48),
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d',
  ENCRYPTION_KEY: b64(32), // exactly 32 bytes after base64 decode
  META_API_VERSION: 'v25.0',
  COOKIE_SAMESITE: 'lax',
  COOKIE_SECURE: 'false',
  COOKIE_DOMAIN: '',
  PLATFORM_REVENUE_SHARE_PERCENT: '5',
};

const example = readFileSync(examplePath, 'utf8');
const lines = example.split(/\r?\n/);

const filled = lines.map((line) => {
  const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
  if (!m) return line;
  const [, key] = m;
  if (key in defaults) return `${key}=${defaults[key]}`;
  return line;
});

writeFileSync(envPath, filled.join('\n'), { mode: 0o600 });
console.log('✓ .env written with local-Docker defaults and freshly-generated secrets.');
console.log('  Next: edit .env to fill Email (RESEND_API_KEY + EMAIL_FROM)/Meta/Bedrock/Flutterwave/Google keys when you reach those phases.');
console.log('  DO NOT commit .env (already in .gitignore).');
