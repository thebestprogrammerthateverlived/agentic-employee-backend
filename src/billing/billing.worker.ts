import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, BILLING_WITHDRAWAL_QUEUE_NAME } from '../queue/constants';
import { WithdrawalService } from './services/withdrawal.service';

@Injectable()
export class BillingWithdrawalWorker implements OnModuleInit, OnModuleDestroy {
  private worker!: Worker;
  private readonly logger = new Logger(BillingWithdrawalWorker.name);

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly withdrawals: WithdrawalService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker(
      BILLING_WITHDRAWAL_QUEUE_NAME,
      async (job: Job<{ withdrawalId: string }>) => {
        this.logger.log(`Processing withdrawal ${job.data.withdrawalId}`);
        await this.withdrawals.executeWithdrawal(job.data.withdrawalId);
      },
      { connection: this.connection, concurrency: 1 },
    );
    this.worker.on('failed', (job, err) => {
      this.logger.error(
        `Withdrawal job ${job?.id} failed: ${err.message}`,
      );
    });
    this.logger.log('BillingWithdrawalWorker started (concurrency=1)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }
}
