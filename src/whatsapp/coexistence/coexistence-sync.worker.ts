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

import { BULLMQ_CONNECTION } from '../../queue/constants';
import { CoexistenceService } from './coexistence.service';
import {
  COEX_SYNC_QUEUE_NAME,
  type CoexSyncJobPayload,
} from './coexistence-sync.queue';

@Injectable()
export class CoexistenceSyncWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CoexistenceSyncWorker.name);
  private worker!: Worker<CoexSyncJobPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    @Inject(forwardRef(() => CoexistenceService))
    private readonly coexistence: CoexistenceService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<CoexSyncJobPayload>(
      COEX_SYNC_QUEUE_NAME,
      async (job) => this.process(job),
      { connection: this.connection, concurrency: 5 },
    );

    this.worker.on('failed', (job, err) =>
      this.logger.error(
        `coex-sync job ${job?.id} (${job?.data.type}) failed after ${job?.attemptsMade}: ${err.message}`,
      ),
    );

    this.logger.log('CoexistenceSyncWorker started (concurrency=5)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }

  private async process(job: Job<CoexSyncJobPayload>): Promise<void> {
    const { type, syncId, phoneNumberId, data } = job.data;

    switch (type) {
      case 'fire_sync':
        if (!syncId) throw new Error('fire_sync requires syncId');
        await this.coexistence.fireSync(syncId);
        break;

      case 'deadline_check':
        if (!syncId) throw new Error('deadline_check requires syncId');
        await this.coexistence.handleDeadlineCheck(syncId);
        break;

      case 'process_history':
        if (!phoneNumberId) throw new Error('process_history requires phoneNumberId');
        await this.coexistence.handleHistoryWebhook(phoneNumberId, data);
        break;

      case 'process_echoes':
        if (!phoneNumberId) throw new Error('process_echoes requires phoneNumberId');
        await this.coexistence.handleMessageEchoes(phoneNumberId, data);
        break;

      case 'process_state_sync':
        if (!phoneNumberId) throw new Error('process_state_sync requires phoneNumberId');
        await this.coexistence.handleStateSync(phoneNumberId, data);
        break;

      default:
        this.logger.warn(`Unknown coex-sync job type: ${type}`);
    }
  }
}
