import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import type { OrderStatusFilter } from './dto/list-orders.dto';
import { UpdateableOrderStatus } from './dto/update-order-status.dto';

interface ListOrdersOptions {
  status?: OrderStatusFilter;
  page?: number;
  limit?: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// Canonical fulfilment sequence after PAID — every transition has to follow
// the order PAID → PROCESSING → SHIPPED → DELIVERED. CANCELLED is allowed
// from any non-DELIVERED/non-FULFILLED state. FULFILLED is the legacy
// terminal value (kept so old rows continue to work) and is treated as
// equivalent to DELIVERED for comparisons.
type FulfilmentStep = 'PAID' | 'PROCESSING' | 'SHIPPED' | 'DELIVERED';
const FULFILMENT_ORDER: FulfilmentStep[] = ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'];

function normaliseStep(s: string): FulfilmentStep | null {
  if (s === 'FULFILLED') return 'DELIVERED';
  if (s === 'PAID' || s === 'PROCESSING' || s === 'SHIPPED' || s === 'DELIVERED') return s;
  return null;
}

/**
 * Dashboard-facing read+write model for orders. The agent-side WRITE path lives
 * in PaymentService (create order on checkout, mark PAID on webhook). This
 * service exposes the OWNER-side actions: status transitions + cancel.
 *
 * All operations are scoped by `businessId` for row-level tenant isolation.
 */
@Injectable()
export class OrdersService {
  constructor(private readonly prisma: PrismaService) {}

  async listOrders(businessId: string, opts: ListOrdersOptions) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(MAX_LIMIT, Math.max(1, opts.limit ?? DEFAULT_LIMIT));

    const where = {
      businessId,
      ...(opts.status ? { paymentStatus: opts.status } : {}),
    } as const;

    const [items, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          items: true,
          // Hydrate the payment summary so the UI can show txRef + status badge
          // without a second round-trip.
          payment: {
            select: {
              id: true,
              txRef: true,
              amount: true,
              platformFee: true,
              status: true,
              checkoutUrl: true,
            },
          },
        },
      }),
      this.prisma.order.count({ where }),
    ]);

    return { items, total, page, limit };
  }

  async getOrder(businessId: string, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        payment: true,
        statusHistory: { orderBy: { changedAt: 'asc' } },
      },
    });
    // Defence-in-depth on row-level isolation: collapse a tenant mismatch into
    // a clean 404 so we never leak the existence of another tenant's order id.
    if (!order || order.businessId !== businessId) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  /**
   * Whitelisted transitions. PAID→PROCESSING→SHIPPED→DELIVERED is the only
   * forward path; CANCELLED is allowed from any non-terminal state. Each
   * transition writes one OrderStatusHistory row so the public + dashboard
   * timeline always reflects truth.
   */
  async updateStatus(
    businessId: string,
    orderId: string,
    target: UpdateableOrderStatus,
    notes?: string,
    changedBy?: string,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        businessId: true,
        paymentStatus: true,
        orderStatus: true,
      },
    });
    if (!order || order.businessId !== businessId) {
      throw new NotFoundException('Order not found');
    }

    // Terminal states block all further transitions. FULFILLED is the legacy
    // alias for DELIVERED — treat the same.
    if (
      order.orderStatus === 'CANCELLED' ||
      order.orderStatus === 'DELIVERED' ||
      order.orderStatus === 'FULFILLED'
    ) {
      throw new BadRequestException(
        `Order is already ${order.orderStatus} — no further transitions allowed.`,
      );
    }

    // CANCELLED is the only verb allowed when payment is not PAID — every
    // other transition requires the webhook to have flipped the order PAID.
    if (target !== UpdateableOrderStatus.CANCELLED && order.paymentStatus !== 'PAID') {
      throw new BadRequestException(
        `Cannot mark ${target.toLowerCase()} — order is not paid (status=${order.paymentStatus}).`,
      );
    }

    // Forward-only fulfilment whitelist: each step is the next one in the
    // canonical sequence.  Skipping (e.g. PAID → DELIVERED) is rejected so the
    // owner can't silently bypass intermediate states.
    if (target !== UpdateableOrderStatus.CANCELLED) {
      const current = normaliseStep(order.orderStatus);
      if (!current) {
        throw new BadRequestException(
          `Cannot transition from status ${order.orderStatus}.`,
        );
      }
      const targetStep = target as unknown as FulfilmentStep;
      const expectedIdx = FULFILMENT_ORDER.indexOf(current) + 1;
      if (FULFILMENT_ORDER[expectedIdx] !== targetStep) {
        throw new BadRequestException(
          `Invalid transition ${order.orderStatus} → ${target}. Expected ${
            FULFILMENT_ORDER[expectedIdx] ?? '(none — already at end)'
          }.`,
        );
      }
    }

    const nextStatus = target as
      | 'PROCESSING'
      | 'SHIPPED'
      | 'DELIVERED'
      | 'CANCELLED';

    return this.prisma.order.update({
      where: { id: orderId },
      data: {
        orderStatus: nextStatus,
        statusHistory: {
          create: {
            status: nextStatus,
            notes: notes,
            changedBy: changedBy,
          },
        },
      },
      include: {
        items: true,
        payment: true,
        statusHistory: { orderBy: { changedAt: 'asc' } },
      },
    });
  }
}
