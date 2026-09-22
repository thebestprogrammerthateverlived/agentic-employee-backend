import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { EnvConfig } from '../common/config/env.config';
import { RedisService } from '../common/services/redis.service';
import { BULLMQ_CONNECTION, INBOUND_QUEUE_NAME } from './constants';
import type { InboundJobPayload } from './inbound-job.types';

// Debounce buffer key — one Redis list per (businessId, customerPhone). Each
// inbound message RPUSHes its text here; the debounce job LRANGE+DELs it and
// joins in arrival order. TTL bounds an orphaned buffer if the delayed job is
// somehow lost (BullMQ retries should prevent this; the TTL is a safety net).
const BUFFER_TTL_SECONDS = 600;

@Injectable()
export class InboundMessageQueue implements OnModuleDestroy {
  private readonly queue: Queue<InboundJobPayload>;
  private readonly debounceWindowMs: number;

  constructor(
    @Inject(BULLMQ_CONNECTION) connection: Redis,
    private readonly redis: RedisService,
    config: ConfigService<EnvConfig, true>,
  ) {
    this.queue = new Queue(INBOUND_QUEUE_NAME, { connection });
    this.debounceWindowMs = config.get('AGENT_DEBOUNCE_WINDOW_MS', { infer: true });
  }

  /**
   * Immediate enqueue — used for the control surface (owner commands) and any
   * path that must not be batched. Tenant customer messages go through
   * {@link enqueueTenantDebounced} instead.
   */
  async enqueue(payload: InboundJobPayload): Promise<void> {
    await this.queue.add('inbound', payload, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
    });
  }

  /**
   * Improvement #5 — message batching / debounce.
   *
   * Buffers the customer's message text in Redis and (re)schedules a SINGLE
   * delayed processing job per conversation. Each new inbound resets the window
   * (we delete the prior delayed job and add a fresh one). When the window
   * elapses with no new message, the worker drains the buffer and runs the
   * agent ONCE on the combined text.
   *
   * Why this shape:
   *  - Idempotency/dedup is enforced upstream at Message.create (unique
   *    whatsappMessageId), so by the time we get here the message is unique.
   *  - We DON'T pass the per-message content on the job — the job just carries
   *    the conversation identity; the worker reads the buffer. This keeps the
   *    "one job per window" invariant even when multiple jobIds race.
   *  - jobId is deterministic per conversation so re-adds collapse to one
   *    delayed job. We remove() the old one first; if removal loses a race the
   *    worker's empty-buffer guard makes the duplicate a no-op.
   *
   * When the window is 0 (debounce disabled), we still buffer+schedule with a
   * 0ms delay so the single-message path is identical (one code path, no agent
   * behaviour change beyond batching).
   */
  async enqueueTenantDebounced(params: {
    businessId: string;
    customerPhone: string;
    conversationId: string;
    phoneNumberId?: string;
    phoneConfig?: InboundJobPayload['phoneConfig'];
    messageId: string;
    whatsappMessageId: string;
    messageType: string;
    content: string;
  }): Promise<void> {
    const bufferKey = this.bufferKey(params.businessId, params.customerPhone);

    // Buffer the raw text in arrival order. Empty content (e.g. an image-only
    // turn) still gets a placeholder so ordering is preserved for the agent.
    await this.redis.rpush(bufferKey, params.content ?? '');
    await this.redis.expire(bufferKey, BUFFER_TTL_SECONDS);

    const jobId = this.debounceJobId(params.businessId, params.customerPhone);

    // Reset the window: drop any pending delayed job for this conversation,
    // then schedule a fresh one. remove() is a no-op if the job already ran.
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      try {
        await existing.remove();
      } catch {
        // Job may have transitioned to active between getJob and remove — the
        // worker's empty-buffer guard handles the resulting duplicate safely.
      }
    }

    await this.queue.add(
      'inbound',
      {
        surface: 'tenant',
        businessId: params.businessId,
        customerPhone: params.customerPhone,
        conversationId: params.conversationId,
        phoneNumberId: params.phoneNumberId,
        phoneConfig: params.phoneConfig,
        // Reference fields are informational only on the debounced path; the
        // worker reads the buffer, not `content`.
        messageId: params.messageId,
        whatsappMessageId: params.whatsappMessageId,
        messageType: params.messageType,
        content: '',
        debounced: true,
      },
      {
        jobId,
        delay: this.debounceWindowMs,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: true,
        removeOnFail: 50,
      },
    );
  }

  /**
   * Drain the buffered messages for a conversation and return them joined in
   * arrival order. Called by the worker when the debounce window fires.
   * Returns null when the buffer is empty (duplicate/raced job → no-op).
   */
  async drainBuffer(
    businessId: string,
    customerPhone: string,
  ): Promise<string | null> {
    const bufferKey = this.bufferKey(businessId, customerPhone);
    const parts = await this.redis.lrange(bufferKey, 0, -1);
    await this.redis.del(bufferKey);
    if (parts.length === 0) return null;
    return parts.filter((p) => p.trim().length > 0).join('\n');
  }

  private bufferKey(businessId: string, customerPhone: string): string {
    return `inbound:buf:${businessId}:${customerPhone}`;
  }

  private debounceJobId(businessId: string, customerPhone: string): string {
    return `debounce:${businessId}:${customerPhone}`;
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
