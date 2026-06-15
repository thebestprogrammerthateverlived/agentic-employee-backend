import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

import { EnvConfig } from '../config/env.config';

/**
 * Single ioredis client for the app. BullMQ in P3 will create its own
 * connections (BullMQ requires `maxRetriesPerRequest: null`); this one is
 * for application reads/writes (locks, agent state, rate-limit counters).
 */
@Injectable()
export class RedisService extends Redis implements OnModuleInit, OnModuleDestroy {
  constructor(config: ConfigService<EnvConfig, true>) {
    super(config.get('REDIS_URL', { infer: true }), {
      lazyConnect: true,
      enableReadyCheck: true,
      maxRetriesPerRequest: 3,
    });
  }

  async onModuleInit(): Promise<void> {
    await this.connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.quit();
  }
}
