import { Inject, Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, BILLING_WITHDRAWAL_QUEUE_NAME } from '../queue/constants';

@Injectable()
export class BillingWithdrawalQueue {
  public readonly queue: Queue;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(BILLING_WITHDRAWAL_QUEUE_NAME, { connection });
  }

  async enqueue(withdrawalId: string) {
    await this.queue.add('execute', { withdrawalId });
  }
}
