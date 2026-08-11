import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, ORDER_CHECKOUT_QUEUE_NAME } from './constants';
import type { OrderCheckoutJobPayload } from './order-checkout-job.types';

@Injectable()
export class OrderCheckoutQueue implements OnModuleDestroy {
  private readonly queue: Queue<OrderCheckoutJobPayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(ORDER_CHECKOUT_QUEUE_NAME, { connection });
  }

  /**
   * Small ~1s delay so the instant ack (sent synchronously by the inbound worker)
   * reaches the customer just before the confirmation card. The card itself is
   * sent with `bypassPairCooldown`, so we no longer need to wait out the 6s pair
   * cooldown — checkout feels near-instant. `priority: 1` (highest) so carts jump
   * ahead of any other jobs sharing the worker.
   */
  async enqueue(payload: OrderCheckoutJobPayload): Promise<void> {
    await this.queue.add('order.checkout', payload, {
      delay: 1_000,
      priority: 1,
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
