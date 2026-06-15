import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, CONVERSATION_RESUME_PING_QUEUE_NAME } from './constants';
import type { ConversationResumePingPayload } from './conversation-resume-ping-job.types';

/**
 * Delayed BullMQ job that pings the owner asking whether the agent can resume
 * on a paused conversation. Scheduled by TakeoverService:
 *   1) initial 30-min "is it quiet?" ping after pause,
 *   2) 24h re-pings if the owner doesn't reply (cap at 3 total via job payload),
 *   3) custom-delay re-pings when the owner says "SNOOZE 1h" etc.
 */
@Injectable()
export class ConversationResumePingQueue implements OnModuleDestroy {
  private readonly queue: Queue<ConversationResumePingPayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(CONVERSATION_RESUME_PING_QUEUE_NAME, { connection });
  }

  async enqueue(
    payload: ConversationResumePingPayload,
    delayMs: number,
  ): Promise<void> {
    await this.queue.add('conversation.resume.ping', payload, {
      delay: Math.max(0, delayMs),
      // Idempotency key — if the same conversation got scheduled twice (e.g.
      // owner manually re-paused), Bull's `jobId` dedup avoids a double ping.
      jobId: `${payload.conversationId}:${payload.attempt}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: true,
      removeOnFail: 100,
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
