import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION, BILLING_DUNNING_QUEUE_NAME } from '../queue/constants';
import { PrismaService } from '../common/services/prisma.service';
import { DunningService } from './services/dunning.service';
import { CardService } from './services/card.service';

@Injectable()
export class BillingDunningWorker implements OnModuleInit, OnModuleDestroy {
  private worker!: Worker;
  private readonly logger = new Logger(BillingDunningWorker.name);

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly prisma: PrismaService,
    private readonly dunning: DunningService,
    private readonly card: CardService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker(
      BILLING_DUNNING_QUEUE_NAME,
      async (job: Job<{ dunningAttemptId: string }>) => {
        this.logger.log(`Processing dunning retry ${job.data.dunningAttemptId}`);

        const { dunningAttemptId } = job.data;

        // Load the attempt to get businessId and amount
        const attempt = await this.prisma.dunningAttempt.findUnique({
          where: { id: dunningAttemptId },
        });

        if (!attempt || attempt.resolvedAt) {
          this.logger.debug(
            `[dunning-worker] Attempt ${dunningAttemptId} not found or already resolved`,
          );
          return;
        }

        // Attempt to charge the card
        const result = await this.card.chargeCard(
          attempt.businessId,
          attempt.amountNgn,
          'Service charge retry',
        );

        // Report the result to the dunning service
        await this.dunning.handleChargeResult(
          dunningAttemptId,
          result.success,
          result.declineType,
        );
      },
      { connection: this.connection, concurrency: 1 },
    );

    this.worker.on('failed', (job, err) => {
      this.logger.error(
        `Dunning job ${job?.id} failed: ${err.message}`,
      );
    });

    this.logger.log('BillingDunningWorker started (concurrency=1)');
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }
}
