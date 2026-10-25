import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import Redis from 'ioredis';

import { PrismaService } from '../common/services/prisma.service';
import { BULLMQ_CONNECTION, CUSTOMER_NOTIFY_QUEUE_NAME } from '../queue/constants';
import type { CustomerNotifyJobPayload } from '../queue/customer-notify-job.types';
import { ConversationWindowService } from '../whatsapp/conversation-window.service';
import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';

/**
 * Sends re-engagement messages to a CUSTOMER (order-cancelled notice, in-window
 * follow-up nudge). Lives in ReengagementModule (imports WhatsappModule for the
 * sender + window service); the enqueue side (CustomerNotifyQueue) lives in
 * QueueModule, so callers (OrdersController cancel, the follow-up scheduler)
 * enqueue without a circular dependency. Free-form messages are gated on the 24h
 * window — skipped (not failed) when it's closed, since the owner still handles it.
 */
@Injectable()
export class CustomerNotifyWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CustomerNotifyWorker.name);
  private worker!: Worker<CustomerNotifyJobPayload>;

  constructor(
    @Inject(BULLMQ_CONNECTION) private readonly connection: Redis,
    private readonly prisma: PrismaService,
    private readonly sender: WhatsappSenderService,
    private readonly window: ConversationWindowService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker<CustomerNotifyJobPayload>(
      CUSTOMER_NOTIFY_QUEUE_NAME,
      async (job: Job<CustomerNotifyJobPayload>) => this.process(job.data),
      { connection: this.connection, concurrency: 10 },
    );
    this.worker.on('failed', (job, err) =>
      this.logger.error(`customer.notify job ${job?.id} failed: ${err.message}`),
    );
    this.logger.log('CustomerNotifyWorker started (concurrency=10)');
  }

  private async process(data: CustomerNotifyJobPayload): Promise<void> {
    const { businessId, customerPhone, conversationId, text } = data;

    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, businessId, customerPhone, channel: 'WHATSAPP' },
      select: { phoneNumberId: true },
    });
    if (!conversation?.phoneNumberId) return;
    const ctx = await this.sender.getTenantContextForNumber(conversation.phoneNumberId, businessId);
    {
      const open = await this.window.isOpen(ctx.phoneNumberId, customerPhone);
      if (!open) {
        this.logger.debug(
          `[customer.notify ${businessId}] 24h window closed for ${customerPhone} — skipping ${data.kind ?? ''}`,
        );
        return;
      }
    }

    await this.sender.sendMessageRateLimited(
      ctx.phoneNumberId,
      customerPhone,
      { type: 'text', body: text },
      { ctx, businessId, purpose: 'proactive' },
    );
    await this.prisma.message.create({
      data: { conversationId, role: 'ASSISTANT', content: text, messageType: 'text' },
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }
}
