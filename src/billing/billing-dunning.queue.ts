import { Inject, Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, BILLING_DUNNING_QUEUE_NAME } from '../queue/constants';

@Injectable()
export class BillingDunningQueue {
  public readonly queue: Queue;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(BILLING_DUNNING_QUEUE_NAME, { connection });
  }

  /**
   * Enqueue a dunning retry job.
   * @param dunningAttemptId - ID of the DunningAttempt record
   * @param delayMs - Delay in milliseconds before retrying
   */
  async enqueueRetry(dunningAttemptId: string, delayMs: number): Promise<void> {
    await this.queue.add('retry', { dunningAttemptId }, { delay: delayMs });
  }
}
