import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  forwardRef,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { TakeoverService } from '../conversations/takeover.service';
import { BULLMQ_CONNECTION, CONVERSATION_RESUME_PING_QUEUE_NAME } from './constants';
import type { ConversationResumePingPayload } from './conversation-resume-ping-job.types';

/**
 * Owner-side "is this quiet enough to resume?" ping. Delegates the real logic
 * to TakeoverService.firePingAttempt, which:
 *   - aborts when the conversation already resumed,
 *   - sends the WA ping via NotificationsService(RESUME_AGENT_PROMPT, WHATSAPP),
 *   - re-enqueues itself for 24h later if attempts < cap (3),
 *   - leaves the conversation paused + adds a dashboard banner otherwise.
 *
 * The worker is intentionally dumb — keeps the policy in one place.
 */
@Injectable()
export class ConversationResumePingWorker
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(ConversationResumePingWorker.name);
  private worker!: Worker<ConversationResumePingPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    // forwardRef because TakeoverService lives in ConversationsModule, which
    // imports QueueModule (this module) for the queue producer. Two-edge cycle
    // — forwardRef on either side breaks it; we put it on the worker.
    @Inject(forwardRef(() => TakeoverService))
    private readonly takeover: TakeoverService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<ConversationResumePingPayload>(
      CONVERSATION_RESUME_PING_QUEUE_NAME,
      async (job) => this.process(job),
      { connection: this.connection, concurrency: 5 },
    );

    this.worker.on('failed', (job, err) =>
      this.logger.error(
        `resume-ping job ${job?.id} failed after ${job?.attemptsMade}: ${err.message}`,
      ),
    );

    this.logger.log('ConversationResumePingWorker started (concurrency=5)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }

  private async process(job: Job<ConversationResumePingPayload>): Promise<void> {
    await this.takeover.firePingAttempt(job.data);
  }
}
