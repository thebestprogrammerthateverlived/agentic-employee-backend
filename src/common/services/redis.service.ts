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
    // With lazyConnect the client starts in status 'wait' and connects on the
    // first command OR an explicit connect(). If some other provider's init hook
    // already issued a command (status → 'connecting'/'ready'), calling connect()
    // again throws "Redis is already connecting/connected" and crashes boot — so
    // only connect from the idle state, and tolerate the connect race.
    if (this.status !== 'wait') return;
    try {
      await this.connect();
    } catch (err) {
      if (!/already connect/i.test((err as Error).message)) throw err;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.quit();
  }
}
