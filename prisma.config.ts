// Prisma 7 config. Datasource URL lives here, not in schema.prisma.
// See https://pris.ly/d/config

import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Use a dummy URL at build/generate time (no DB connection needed for codegen).
    // Real URL is injected via env at runtime and for migrations.
    url: process.env.DATABASE_URL ?? 'postgresql://placeholder:placeholder@localhost:5432/placeholder',
  },
});
