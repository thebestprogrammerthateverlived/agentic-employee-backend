import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION } from '../../queue/constants';

export const COEX_SYNC_QUEUE_NAME = 'coexistence.sync';

export interface CoexSyncJobPayload {
  type:
    | 'fire_sync'
    | 'deadline_check'
    | 'process_history'
    | 'process_echoes'
    | 'process_state_sync';
  syncId?: string;
  businessId?: string;
  phoneNumberId?: string;
  data?: unknown;
}

@Injectable()
export class CoexistenceSyncQueue implements OnModuleDestroy {
  private readonly queue: Queue<CoexSyncJobPayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue<CoexSyncJobPayload>(COEX_SYNC_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
  }

  async enqueue(payload: CoexSyncJobPayload): Promise<void> {
    await this.queue.add(payload.type, payload);
  }

  async enqueueDelayed(
    payload: CoexSyncJobPayload,
    delayMs: number,
  ): Promise<void> {
    await this.queue.add(payload.type, payload, { delay: delayMs });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
