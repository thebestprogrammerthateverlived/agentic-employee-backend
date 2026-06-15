import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../common/services/prisma.service';
import { ReceiptsService } from './receipts.service';

/**
 * Dashboard endpoints for receipt PDF generation. The full owner flow:
 *   GET  /receipts/order/:orderId             → stream PDF to browser
 *   POST /receipts/order/:orderId/email-customer → send PDF to customer email
 *
 * The payment webhook also auto-emails the customer via the receipt.send queue.
 */
@Controller('receipts')
@UseGuards(JwtAuthGuard)
export class ReceiptsController {
  constructor(
    private readonly receipts: ReceiptsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('order/:orderId')
  async download(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId') orderId: string,
    @Res() res: FastifyReply,
  ): Promise<void> {
    const pdf = await this.receipts.generatePdf(orderId, user.businessId);
    res
      .header('Content-Type', 'application/pdf')
      .header(
        'Content-Disposition',
        `attachment; filename="receipt-${orderId}.pdf"`,
      )
      .header('Cache-Control', 'no-store')
      .send(pdf);
  }

  @Post('order/:orderId/email-customer')
  async emailCustomer(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId') orderId: string,
  ): Promise<{ ok: true }> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, businessId: true, customerPhone: true, customerName: true },
    });
    if (!order || order.businessId !== user.businessId) {
      throw new NotFoundException('Order not found');
    }
    // WhatsApp orders rarely carry the customer's email — Order schema doesn't
    // store one yet. Refuse cleanly so the UI can disable the button rather
    // than fire a useless request.
    throw new BadRequestException(
      "We don't have a customer email on file for this order. Add an email field on Order to enable this.",
    );
  }
}
