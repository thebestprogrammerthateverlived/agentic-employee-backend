import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import { PrismaService } from '../../../common/services/prisma.service';
import { Prisma } from '../../../generated/prisma/client';

/**
 * Customer-recall tools for the platform support agent (owner-facing).
 *
 * The owner asks, over the control number, "remember this customer?" / "who is
 * <name/number>?" / "my last customer" — and gets a GROUNDED answer built only
 * from this business's real Conversation/Message/Order rows.
 *
 * SECURITY / TENANCY: businessId is bound at construction from the owner's
 * verified ownerPhone match — the LLM NEVER passes a businessId. Every query is
 * filtered by that businessId, so an owner can only ever recall THEIR OWN
 * customers (row-level isolation). Cross-tenant lookup is structurally
 * impossible.
 *
 * GROUNDING: the tools return exactly what the DB holds. The support prompt
 * instructs the agent to state ONLY what these return and to say "no record"
 * when nothing matches — never to invent a customer, date, or conversation.
 */

function formatNaira(amount: number | string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  return `₦${n.toLocaleString('en-NG')}`;
}

function truncate(s: string, max = 160): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/**
 * find_customer — search this business's customers by name or phone (or a
 * fragment of either). Returns up to 5 matches with a light summary so the owner
 * (via the agent) can pick the right one.
 */
export function createFindCustomerTool(prisma: PrismaService, businessId: string) {
  return tool(
    async ({ query }) => {
      const q = (query ?? '').trim();
      if (!q) {
        return JSON.stringify({
          found: false,
          message: 'Ask the owner for the customer name or phone number to look up.',
        });
      }
      const digits = q.replace(/\D/g, '');
      const or: Prisma.ConversationWhereInput[] = [
        { customerName: { contains: q, mode: 'insensitive' } },
      ];
      if (digits.length >= 3) or.push({ customerPhone: { contains: digits } });

      const convos = await prisma.conversation.findMany({
        where: { businessId, OR: or },
        orderBy: { lastCustomerMessageAt: 'desc' },
        take: 5,
        select: {
          customerPhone: true,
          customerName: true,
          lastCustomerMessageAt: true,
          createdAt: true,
          _count: { select: { messages: true, orders: true } },
        },
      });

      if (convos.length === 0) {
        return JSON.stringify({
          found: false,
          message: `No customer on record matches "${q}".`,
        });
      }
      return JSON.stringify({
        found: true,
        count: convos.length,
        customers: convos.map((c) => ({
          customerPhone: c.customerPhone,
          customerName: c.customerName ?? null,
          lastChattedAt: c.lastCustomerMessageAt ?? c.createdAt,
          messageCount: c._count.messages,
          orderCount: c._count.orders,
        })),
      });
    },
    {
      name: 'find_customer',
      description:
        "Search THIS business's own customers by name or phone number (or a fragment). Use it first when the owner asks to remember / look up / recall a customer. Returns up to 5 matches (name, phone, when they last chatted, message & order counts). Then use get_customer_recall for the full history of the right one.",
      schema: z.object({
        query: z
          .string()
          .describe('A customer name or phone number (or part of either) to search for.'),
      }),
    },
  );
}

/**
 * get_customer_recall — full grounded recall for ONE customer (by phone or
 * name). Returns who they are, when they first/last chatted, recent message
 * snippets, and their orders — all from the real record.
 */
export function createGetCustomerRecallTool(prisma: PrismaService, businessId: string) {
  return tool(
    async ({ customer }) => {
      const q = (customer ?? '').trim();
      if (!q) {
        return JSON.stringify({ found: false, message: 'Provide a customer phone or name.' });
      }
      const digits = q.replace(/\D/g, '');
      const or: Prisma.ConversationWhereInput[] = [
        { customerName: { contains: q, mode: 'insensitive' } },
      ];
      if (digits.length >= 3) or.push({ customerPhone: { contains: digits } });

      const convo = await prisma.conversation.findFirst({
        where: { businessId, OR: or },
        orderBy: { lastCustomerMessageAt: 'desc' },
        select: {
          customerPhone: true,
          customerName: true,
          createdAt: true,
          lastCustomerMessageAt: true,
          _count: { select: { messages: true } },
          messages: {
            orderBy: { createdAt: 'desc' },
            take: 10,
            select: { role: true, content: true, createdAt: true },
          },
          orders: {
            orderBy: { createdAt: 'desc' },
            take: 5,
            select: {
              createdAt: true,
              paymentStatus: true,
              orderStatus: true,
              totalAmount: true,
              items: { select: { productName: true, quantity: true } },
            },
          },
        },
      });

      if (!convo) {
        return JSON.stringify({
          found: false,
          message: `No record of a customer matching "${q}" for this store.`,
        });
      }

      return JSON.stringify({
        found: true,
        customerPhone: convo.customerPhone,
        customerName: convo.customerName ?? null,
        firstSeen: convo.createdAt,
        lastChattedAt: convo.lastCustomerMessageAt ?? convo.createdAt,
        totalMessages: convo._count.messages,
        // Oldest→newest of the last 10, so the agent reads the flow naturally.
        recentMessages: [...convo.messages].reverse().map((m) => ({
          who: m.role === 'ASSISTANT' ? 'agent' : m.role === 'USER' ? 'customer' : m.role.toLowerCase(),
          text: truncate(m.content),
          at: m.createdAt,
        })),
        orders: convo.orders.map((o) => ({
          placedAt: o.createdAt,
          items: o.items.map((it) => `${it.quantity}× ${it.productName}`).join(', '),
          total: formatNaira(o.totalAmount.toString()),
          paymentStatus: o.paymentStatus,
          orderStatus: o.orderStatus,
        })),
      });
    },
    {
      name: 'get_customer_recall',
      description:
        "Pull the full history of ONE of this business's customers by phone (or name): when they first and last chatted, recent message snippets, and their orders. Use after find_customer, or directly when the owner gives a specific number/name. State ONLY what this returns; if found is false, tell the owner there is no record.",
      schema: z.object({
        customer: z
          .string()
          .describe('The customer phone number (preferred, from find_customer) or their name.'),
      }),
    },
  );
}
