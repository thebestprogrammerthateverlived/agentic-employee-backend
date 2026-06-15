import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';
import { WhatsappRateLimitedException, WhatsappPairCooldownException } from '../whatsapp/whatsapp-rate-limit.exceptions';
import { BULLMQ_CONNECTION } from './constants';
import { WA_SEND_RETRY_QUEUE_NAME, type WhatsappSendRetryPayload } from './whatsapp-send-retry.queue';

/**
 * Re-attempts WhatsApp sends that were rate-limited by the tenant-per-minute cap.
 * Up to 3 attempts (queue-level), then dropped with a warn — we don't keep
 * piling messages onto a tenant that's flooded.
 */
@Injectable()
export class WhatsappSendRetryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsappSendRetryWorker.name);
  private worker!: Worker<WhatsappSendRetryPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly sender: WhatsappSenderService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<WhatsappSendRetryPayload>(
      WA_SEND_RETRY_QUEUE_NAME,
      async (job) => this.process(job),
      { connection: this.connection, concurrency: 5 },
    );

    this.worker.on('failed', (job, err) => {
      if (job && job.attemptsMade >= (job.opts.attempts ?? 3)) {
        this.logger.warn(
          `[WA_RATE] dropped after retries — job=${job.id} customer=${job.data?.customerPhone} reason=${err.message}`,
        );
      }
    });

    this.logger.log('WhatsappSendRetryWorker started (concurrency=5)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }

  private async process(job: Job<WhatsappSendRetryPayload>): Promise<void> {
    const { businessId, useControl, customerPhone, message } = job.data;

    const ctx = useControl
      ? this.sender.getControlContext()
      : await this.sender.getTenantContext(businessId!);

    try {
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        customerPhone,
        message,
        { ctx, businessId, useControl, skipRetryEnqueue: true },
      );
    } catch (err) {
      // Pair cooldown on retry → drop quietly. Tenant cap → let BullMQ retry.
      if (err instanceof WhatsappPairCooldownException) {
        this.logger.warn(
          `[WA_RATE] retry pair-cooldown — dropping job ${job.id} for ${customerPhone}`,
        );
        return;
      }
      if (err instanceof WhatsappRateLimitedException) {
        throw err; // BullMQ will retry per backoff config
      }
      throw err;
    }
  }
}
