import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

import { EnvConfig } from '../common/config/env.config';
import { BULLMQ_CONNECTION } from './constants';

export const BullMQConnectionProvider = {
  provide: BULLMQ_CONNECTION,
  useFactory: (config: ConfigService<EnvConfig, true>): Redis => {
    return new Redis(config.get('REDIS_URL', { infer: true }), {
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
      lazyConnect: false,
    });
  },
  inject: [ConfigService],
};
