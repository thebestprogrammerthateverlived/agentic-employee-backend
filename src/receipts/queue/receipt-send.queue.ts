import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION } from '../../queue/constants';

export const RECEIPT_SEND_QUEUE_NAME = 'receipt.send';

export interface ReceiptSendPayload {
  orderId: string;
  businessId: string;
  customerEmail?: string; // we don't currently store one — silent skip when absent
}

@Injectable()
export class ReceiptSendQueue implements OnModuleDestroy {
  private readonly queue: Queue<ReceiptSendPayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(RECEIPT_SEND_QUEUE_NAME, { connection });
  }

  async enqueue(payload: ReceiptSendPayload): Promise<void> {
    await this.queue.add('receipt.send', payload, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: 500,
      removeOnFail: 500,
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
