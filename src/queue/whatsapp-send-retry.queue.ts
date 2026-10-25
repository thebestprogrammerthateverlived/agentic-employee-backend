import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION } from './constants';
import type { OutboundMessage } from '../whatsapp/types/webhook-payload.types';
import type { WhatsappSendPurpose } from '../whatsapp/whatsapp-recipient-policy.types';

export const WA_SEND_RETRY_QUEUE_NAME = 'whatsapp.send.retry';

export interface WhatsappSendRetryPayload {
  phoneNumberId: string;
  // Used to re-resolve credentials at send time — DON'T cache the token here.
  businessId?: string;
  // When set, use control context instead of tenant context.
  useControl?: boolean;
  customerPhone: string;
  message: OutboundMessage;
  purpose?: WhatsappSendPurpose;
}

@Injectable()
export class WhatsappSendRetryQueue implements OnModuleDestroy {
  private readonly queue: Queue<WhatsappSendRetryPayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(WA_SEND_RETRY_QUEUE_NAME, { connection });
  }

  async enqueue(payload: WhatsappSendRetryPayload, delayMs = 60_000): Promise<void> {
    await this.queue.add('whatsapp.send.retry', payload, {
      attempts: 3,
      delay: delayMs,
      backoff: { type: 'exponential', delay: 60_000 },
      removeOnComplete: 500,
      removeOnFail: 500,
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
