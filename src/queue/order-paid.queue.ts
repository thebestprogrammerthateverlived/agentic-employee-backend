import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, ORDER_PAID_QUEUE_NAME } from './constants';
import type { OrderPaidJobPayload } from './order-paid-job.types';

@Injectable()
export class OrderPaidQueue implements OnModuleDestroy {
  private readonly queue: Queue<OrderPaidJobPayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(ORDER_PAID_QUEUE_NAME, { connection });
  }

  async enqueue(payload: OrderPaidJobPayload): Promise<void> {
    await this.queue.add('order.paid', payload, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
