import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, CUSTOMER_NOTIFY_QUEUE_NAME } from './constants';
import type { CustomerNotifyJobPayload } from './customer-notify-job.types';

@Injectable()
export class CustomerNotifyQueue implements OnModuleDestroy {
  private readonly queue: Queue<CustomerNotifyJobPayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(CUSTOMER_NOTIFY_QUEUE_NAME, { connection });
  }

  async enqueue(payload: CustomerNotifyJobPayload): Promise<void> {
    await this.queue.add('customer.notify', payload, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: 500,
      removeOnFail: 200,
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
