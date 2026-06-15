import { Module } from '@nestjs/common';

import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

/**
 * Dashboard read + write side for orders. PrismaService is provided by @Global
 * CommonModule; RefundsService comes from @Global RefundsModule (used in the
 * cancel endpoint to auto-issue a full refund on paid orders).
 */
@Module({
  controllers: [OrdersController],
  providers: [OrdersService],
  exports: [OrdersService],
})
export class OrdersModule {}
