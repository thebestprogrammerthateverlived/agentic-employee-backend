import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';

import { EnvConfig } from '../config/env.config';
// Prisma 7 generates the client into a project folder (see schema.prisma
// `output`). Import from there, not from '@prisma/client'.
import { PrismaClient } from '../../generated/prisma/client';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor(config: ConfigService<EnvConfig, true>) {
    // Prisma 7 requires a driver adapter — the Rust engine is gone, the
    // node-postgres driver does the network work directly.
    super({
      adapter: new PrismaPg({
        connectionString: config.get('DATABASE_URL', { infer: true }),
      }),
      // Prisma 7's Rust-free client engine has higher per-call overhead and a
      // slow cold start; the default interactive-transaction maxWait (2000ms)
      // is regularly exceeded on the first/cold transaction, which 500s flows
      // like /auth/register with "Unable to start a transaction in the given
      // time." (see prisma/prisma#27990 — open regression, no fix released as
      // of 7.8.0). Give transactions realistic headroom. Warm queries settle
      // to ~0.5s, so this only matters for cold hits.
      transactionOptions: {
        maxWait: 10_000,
        timeout: 20_000,
      },
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    // Warm the engine + the interactive-transaction path at boot so the first
    // real request (e.g. registration) doesn't pay the cold-start penalty.
    // Best-effort: never block or fail startup on this — queries still warm on
    // first use if it errors.
    try {
      await this.$queryRaw`SELECT 1`;
      await this.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
      });
    } catch {
      // ignore — warm-up is an optimization, not a requirement.
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
