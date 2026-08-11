import { Module } from '@nestjs/common';

import { QueueModule } from '../queue';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { OrderFollowupSchedulerService } from './order-followup-scheduler.service';

/**
 * Dashboard read + write side for orders. PrismaService is provided by @Global
 * CommonModule; RefundsService comes from @Global RefundsModule (used in the
 * cancel endpoint to auto-issue a full refund on paid orders).
 * OrderFollowupSchedulerService runs the re-engagement owner-escalation sweep.
 */
@Module({
  imports: [QueueModule],
  controllers: [OrdersController],
  providers: [OrdersService, OrderFollowupSchedulerService],
  exports: [OrdersService],
})
export class OrdersModule {}
