#!/usr/bin/env node
// One-shot DB bootstrap.
//
// Schema.prisma declares the pg_trgm extension AND the GIN trigram indexes via
// `@@index(..., type: Gin, ops: raw("gin_trgm_ops"))`, so `prisma migrate dev
// --name init` produces a single migration with extension + tables + GIN
// indexes — and Prisma's drift detection won't try to drop them.
//
// Idempotent: re-running detects the init migration and skips.

import { execSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const MIGRATIONS_DIR = resolve(process.cwd(), 'prisma', 'migrations');

function hasMigrationEndingWith(suffix) {
  if (!existsSync(MIGRATIONS_DIR)) return false;
  return readdirSync(MIGRATIONS_DIR).some((n) => n.endsWith(suffix));
}

function run(cmd) {
  console.log(`\n$ ${cmd}\n`);
  execSync(cmd, { stdio: 'inherit' });
}

if (!hasMigrationEndingWith('_init')) {
  console.log('→ Creating initial migration (tables + pg_trgm extension + GIN indexes)');
  run('pnpm prisma migrate dev --name init');
} else {
  console.log('✓ Initial migration already exists, running migrate dev to apply any pending');
  run('pnpm prisma migrate dev');
}

console.log('\n✓ Database initialized.');
