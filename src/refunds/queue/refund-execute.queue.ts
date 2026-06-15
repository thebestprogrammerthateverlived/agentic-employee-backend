import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import {
  BULLMQ_CONNECTION,
  REFUND_EXECUTE_QUEUE_NAME,
} from '../../queue/constants';

export interface RefundExecutePayload {
  refundRequestId: string;
}

/**
 * Async execution of approved refunds. The `approve` endpoint enqueues onto
 * this queue rather than calling Flutterwave inline so:
 *   - the controller stays sub-100ms,
 *   - we get BullMQ's retry+backoff on transient FLW failures,
 *   - the worker can emit the customer/owner notifications independently of
 *     the approval round-trip.
 *
 * Three retries with exponential backoff — refunds can lag if Flutterwave's
 * upstream is slow.
 */
@Injectable()
export class RefundExecuteQueue implements OnModuleDestroy {
  private readonly queue: Queue<RefundExecutePayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(REFUND_EXECUTE_QUEUE_NAME, { connection });
  }

  async enqueue(payload: RefundExecutePayload): Promise<void> {
    await this.queue.add('refund.execute', payload, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 60_000 },
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
