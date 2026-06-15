import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import type { PrismaService } from '../../common/services/prisma.service';

// RFC-822 is too permissive; the spec allows a basic shape check that matches
// the front-of-the-funnel "give me your email" use case. Mirrors the same
// regex baked into the agent prompt so the LLM and the tool agree on validity.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface CustomerInfoToolCtx {
  businessId: string;
}

/**
 * Captures the customer's email AFTER a successful payment so the receipt
 * worker can email them a PDF. Scoped by businessId — refuses to update an
 * order belonging to a different tenant.
 */
export function createUpdateCustomerEmailTool(
  prisma: PrismaService,
  ctx: CustomerInfoToolCtx,
) {
  return tool(
    async ({ order_id, email }) => {
      const trimmed = email.trim();
      if (!EMAIL_RE.test(trimmed)) {
        return JSON.stringify({ ok: false, reason: 'invalid-email-format' });
      }
      const order = await prisma.order.findUnique({
        where: { id: order_id },
        select: { id: true, businessId: true, customerEmail: true },
      });
      if (!order || order.businessId !== ctx.businessId) {
        return JSON.stringify({ ok: false, reason: 'order-not-found' });
      }
      if (order.customerEmail) {
        // Idempotent: don't blow away an existing email if the agent re-calls.
        return JSON.stringify({ ok: true, alreadySet: true });
      }
      await prisma.order.update({
        where: { id: order_id },
        data: { customerEmail: trimmed },
      });
      return JSON.stringify({ ok: true });
    },
    {
      name: 'update_customer_email',
      description:
        "Persist the customer's email address against their order so a receipt PDF can be emailed to them. Only call AFTER confirming a payment and only when the customer has shared an email-shaped string.",
      schema: z.object({
        order_id: z.string().describe('The order ID to attach the email to'),
        email: z.string().describe("The customer's email address"),
      }),
    },
  );
}
