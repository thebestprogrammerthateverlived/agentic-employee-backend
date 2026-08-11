import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, ORDER_CHECKOUT_QUEUE_NAME } from '../../queue/constants';
import type { OrderCheckoutJobPayload } from '../../queue/order-checkout-job.types';
import { CheckoutService } from '../checkout.service';

/**
 * Consumes `order.checkout` jobs (enqueued by the inbound worker after the
 * instant ack) and drives the native-cart checkout: JIT catalog pull → resolve →
 * price → confirmation card / address prompt. Lives in CatalogModule (the enqueue
 * side lives in QueueModule) so there's no circular module dependency.
 */
@Injectable()
export class OrderCheckoutWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderCheckoutWorker.name);
  private worker!: Worker<OrderCheckoutJobPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly checkout: CheckoutService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<OrderCheckoutJobPayload>(
      ORDER_CHECKOUT_QUEUE_NAME,
      async (job: Job<OrderCheckoutJobPayload>) => this.checkout.handleOrder(job.data),
      // Dedicated worker pool (separate from the agent-chat `whatsapp.inbound`
      // queue) so carts are never stuck behind chat traffic. High concurrency +
      // priority:1 on the jobs handles bursts (e.g. a sale) fast.
      { connection: this.connection, concurrency: 25 },
    );

    this.worker.on('failed', (job, err) =>
      this.logger.error(
        `order.checkout job ${job?.id} failed after ${job?.attemptsMade}: ${err.message}`,
      ),
    );

    this.logger.log('OrderCheckoutWorker started (concurrency=5)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }
}
