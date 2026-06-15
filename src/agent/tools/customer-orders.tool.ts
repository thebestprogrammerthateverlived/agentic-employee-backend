import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import type { PrismaService } from '../../common/services/prisma.service';

interface CustomerOrdersToolCtx {
  businessId: string;
  customerPhone: string;
}

// MVP currency: NGN. Mirrors the formatter used in the notification templates.
function formatNaira(amount: number | string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  return `₦${n.toLocaleString('en-NG')}`;
}

/**
 * Improvement #1 — order memory.
 *
 * Returns THIS customer's recent orders for THIS business, newest first.
 * Tenant + customer scoped (businessId + customerPhone) so the agent can:
 *   - answer "where is my order?" / "what did I buy?" without asking for an
 *     order ID the customer was never given, and
 *   - avoid re-asking "did you pay?" when the latest order is already PAID.
 *
 * Returns a compact JSON the LLM can read directly: each order carries an
 * items summary, total, payment + fulfilment status, createdAt, and any
 * tracking/shipment info already on file.
 */
export function createGetCustomerOrdersTool(
  prisma: PrismaService,
  ctx: CustomerOrdersToolCtx,
) {
  return tool(
    async ({ limit }) => {
      const take = Math.min(Math.max(limit ?? 5, 1), 10);
      const orders = await prisma.order.findMany({
        where: {
          businessId: ctx.businessId,
          customerPhone: ctx.customerPhone,
        },
        orderBy: { createdAt: 'desc' },
        take,
        select: {
          id: true,
          totalAmount: true,
          paymentStatus: true,
          orderStatus: true,
          createdAt: true,
          publicTrackToken: true,
          items: {
            select: { productName: true, quantity: true, unitPrice: true },
          },
          shipments: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: {
              trackingNumber: true,
              status: true,
              providerId: true,
              estimatedDeliveryAt: true,
            },
          },
        },
      });

      if (orders.length === 0) {
        return JSON.stringify({
          success: true,
          count: 0,
          orders: [],
          message:
            'This customer has no orders on file. Do NOT ask for an order ID — help them place a new order instead.',
        });
      }

      return JSON.stringify({
        success: true,
        count: orders.length,
        orders: orders.map((o) => {
          const shipment = o.shipments[0];
          return {
            orderId: o.id,
            itemsSummary: o.items
              .map((i) => `${i.quantity}× ${i.productName}`)
              .join(', '),
            total: formatNaira(o.totalAmount.toString()),
            paymentStatus: o.paymentStatus,
            orderStatus: o.orderStatus,
            createdAt: o.createdAt.toISOString(),
            tracking: shipment
              ? {
                  trackingNumber: shipment.trackingNumber,
                  status: shipment.status,
                  carrier: shipment.providerId,
                  estimatedDeliveryAt:
                    shipment.estimatedDeliveryAt?.toISOString() ?? null,
                }
              : null,
          };
        }),
      });
    },
    {
      name: 'get_customer_orders',
      description:
        "Look up THIS customer's own recent orders with THIS business (newest first). " +
        'Call this BEFORE asking the customer for an order number or asking "did you pay?" — ' +
        'it returns each order with an items summary, total, paymentStatus, orderStatus, ' +
        'createdAt, and tracking info if a shipment exists. Use it to answer "where is my order?", ' +
        '"what did I buy?", refund/return questions, and to confirm payment status without re-asking.',
      schema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe('How many recent orders to return (default 5, max 10)'),
      }),
    },
  );
}
