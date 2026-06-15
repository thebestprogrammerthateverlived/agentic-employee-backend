import {
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';

import { PrismaService } from '../common/services/prisma.service';

interface PublicOrderResponse {
  businessName: string;
  orderId: string;
  orderDate: string;
  customerPhoneLast4: string;
  items: {
    productName: string;
    quantity: number;
    unitPrice: string;
    lineTotal: string;
  }[];
  totalAmount: string;
  paymentStatus: string;
  orderStatus: string;
  // Sanitized order-status history for the public tracker. Only `status` +
  // `changedAt` are exposed — `notes` and `changedBy` are owner-only.
  statusHistory: { status: string; changedAt: string }[];
  shipment:
    | {
        trackingNumber: string | null;
        status: string | null;
        carrier: string | null;
        labelUrl: string | null;
      }
    | null;
}

/**
 * Public, no-auth deep-link order tracker. Accessed via the URL the agent
 * shares after a successful payment. The `:token` is a 32-byte hex random
 * stored on Order.publicTrackToken; the lookup uses timingSafeEqual + 404s on
 * any mismatch so an enumeration attack against /public/orders/:id can't
 * distinguish "wrong token" from "no such order".
 */
@Controller('public/orders')
export class PublicOrderController {
  constructor(private readonly prisma: PrismaService) {}

  @Get(':orderId/:token')
  @Header('Cache-Control', 'no-store')
  async getOne(
    @Param('orderId') orderId: string,
    @Param('token') token: string,
  ): Promise<PublicOrderResponse> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        shipments: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            providerId: true,
            trackingNumber: true,
            status: true,
            labelUrl: true,
          },
        },
        // Sanitized history for the public timeline — only status + changedAt.
        // `notes` and `changedBy` are owner-only and never shipped to the
        // public endpoint.
        statusHistory: {
          orderBy: { changedAt: 'asc' },
          select: { status: true, changedAt: true },
        },
        business: { select: { businessName: true } },
      },
    });

    if (!order || !order.publicTrackToken) {
      throw new NotFoundException();
    }

    // Constant-time compare — guard against length mismatch first.
    const a = Buffer.from(order.publicTrackToken);
    const b = Buffer.from(token);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new NotFoundException();
    }

    const items = order.items.map((it) => ({
      productName: it.productName,
      quantity: it.quantity,
      unitPrice: String(it.unitPrice),
      lineTotal: (Number(it.unitPrice) * it.quantity).toFixed(2),
    }));

    const shipment = order.shipments[0]
      ? {
          trackingNumber: order.shipments[0].trackingNumber ?? null,
          status: order.shipments[0].status ?? null,
          carrier: order.shipments[0].providerId ?? null,
          labelUrl: order.shipments[0].labelUrl ?? null,
        }
      : null;

    return {
      businessName: order.business.businessName,
      orderId: order.id,
      orderDate: order.createdAt.toISOString(),
      customerPhoneLast4: (order.customerPhone ?? '').slice(-4),
      items,
      totalAmount: String(order.totalAmount),
      paymentStatus: order.paymentStatus,
      orderStatus: order.orderStatus,
      statusHistory: order.statusHistory.map((h) => ({
        status: String(h.status),
        changedAt: h.changedAt.toISOString(),
      })),
      shipment,
    };
  }
}
