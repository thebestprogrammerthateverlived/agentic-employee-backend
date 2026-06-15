import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { PrismaService } from './common/services/prisma.service';
import { RedisService } from './common/services/redis.service';

type ComponentStatus = 'ok' | 'fail';

interface HealthReport {
  status: 'ok' | 'degraded';
  db: ComponentStatus;
  redis: ComponentStatus;
  uptimeSeconds: number;
  /** Populated from process.env.APP_VERSION when CI injects it on deploy. */
  version?: string;
}

/**
 * Per-probe timeout — short enough that a stuck dependency does not stall
 * Cloud Run's HTTP health probe (which uses its own outer timeout) but long
 * enough that a momentary network blip across the VPC connector does not
 * flap us into "degraded". Tune if Memorystore p99 latency creeps up.
 */
const PROBE_TIMEOUT_MS = 2000;

@Controller()
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  @Get('health')
  @HttpCode(HttpStatus.OK) // overridden below when degraded
  async health(@Res({ passthrough: true }) reply: FastifyReply): Promise<HealthReport> {
    // Probe both dependencies in parallel — neither blocks the other, and the
    // worst case for the whole endpoint stays bounded by PROBE_TIMEOUT_MS.
    const [db, redis] = await Promise.all([
      this.pingDatabase(),
      this.pingRedis(),
    ]);

    const status: HealthReport['status'] =
      db === 'ok' && redis === 'ok' ? 'ok' : 'degraded';

    const report: HealthReport = {
      status,
      db,
      redis,
      uptimeSeconds: Math.round(process.uptime()),
    };

    const version = process.env.APP_VERSION;
    if (version) {
      report.version = version;
    }

    // Cloud Run / uptime checks rely on the HTTP code, not the body, to mark
    // the instance unhealthy. Body shape is identical either way so the same
    // smoke-test script can parse both paths.
    if (status !== 'ok') {
      reply.status(HttpStatus.SERVICE_UNAVAILABLE);
    }

    return report;
  }

  private async pingDatabase(): Promise<ComponentStatus> {
    try {
      await this.withTimeout(
        // `SELECT 1` is the canonical liveness query — no table dependencies,
        // no plan-cache surprises across Prisma versions.
        this.prisma.$queryRaw`SELECT 1`,
        PROBE_TIMEOUT_MS,
        'db',
      );
      return 'ok';
    } catch (err) {
      this.logger.warn(
        `Health probe: database ping failed — ${(err as Error).message}`,
      );
      return 'fail';
    }
  }

  private async pingRedis(): Promise<ComponentStatus> {
    try {
      // ioredis exposes .ping() directly on the client; RedisService extends Redis.
      const result = await this.withTimeout(
        this.redis.ping(),
        PROBE_TIMEOUT_MS,
        'redis',
      );
      // ioredis returns 'PONG' on success.
      return result === 'PONG' ? 'ok' : 'fail';
    } catch (err) {
      this.logger.warn(
        `Health probe: redis ping failed — ${(err as Error).message}`,
      );
      return 'fail';
    }
  }

  private withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${label} probe timed out after ${ms}ms`));
      }, ms);
      promise
        .then((value) => {
          clearTimeout(timer);
          resolve(value);
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  }
}
