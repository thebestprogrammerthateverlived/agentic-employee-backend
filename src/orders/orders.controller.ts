import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { ListOrdersDto } from './dto/list-orders.dto';
import {
  UpdateableOrderStatus,
  UpdateOrderStatusDto,
} from './dto/update-order-status.dto';
import { OrdersService } from './orders.service';
import { CustomerNotifyQueue } from '../queue/customer-notify.queue';
import { RefundsService } from '../refunds/refunds.service';
import { RefundType } from '../refunds/dto/create-refund.dto';

@Controller('orders')
@UseGuards(JwtAuthGuard)
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    // @Global RefundsModule — direct injection without module import.
    private readonly refunds: RefundsService,
    // Re-engagement: tell the customer in-chat when the owner cancels their order.
    private readonly customerNotify: CustomerNotifyQueue,
  ) {}

  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() dto: ListOrdersDto,
  ) {
    return this.orders.listOrders(user.businessId, {
      status: dto.status,
      page: dto.page,
      limit: dto.limit,
    });
  }

  @Get(':id')
  getOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.orders.getOrder(user.businessId, id);
  }

  @Patch(':id/status')
  updateStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateOrderStatusDto,
  ) {
    return this.orders.updateStatus(
      user.businessId,
      id,
      dto.status,
      dto.notes,
      user.businessId,
    );
  }

  /**
   * Owner cancels an order. If the order is already paid, this also creates a
   * full RefundRequest and ENQUEUES `refund.execute` so the Flutterwave round-
   * trip happens off the request thread. Owner gets a REFUND_EXECUTED ping
   * once the worker finishes; failures fan out to REFUND_ESCALATED.
   */
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    const order = await this.orders.getOrder(user.businessId, id);
    if (order.orderStatus === 'CANCELLED' || order.orderStatus === 'FULFILLED') {
      throw new BadRequestException(
        `Order is already ${order.orderStatus} — cannot cancel.`,
      );
    }

    const updated = await this.orders.updateStatus(
      user.businessId,
      id,
      UpdateableOrderStatus.CANCELLED,
    );

    // Let the customer know in-chat (the AI "responds accordingly"). Best-effort,
    // window-gated (skipped if the 24h window has closed — the owner handles it).
    await this.customerNotify.enqueue({
      businessId: user.businessId,
      customerPhone: order.customerPhone,
      conversationId: order.conversationId,
      text:
        `Hi! Your order has been cancelled — no problem at all. 🙂 ` +
        `If you change your mind or want to order something else, just let me know here and I'll be happy to help!`,
      requireOpenWindow: true,
      kind: 'cancel',
    });

    if (order.paymentStatus === 'PAID') {
      const refund = await this.refunds.createManualByOwner(
        user.businessId,
        user.businessId,
        id,
        RefundType.FULL_REFUND,
        Number(order.totalAmount),
        'Order cancelled by owner',
      );
      await this.refunds.approve(
        refund.id,
        user.businessId,
        user.businessId,
        Number(order.totalAmount),
      );
      return { order: updated, refundRequestId: refund.id };
    }

    return { order: updated };
  }
}
