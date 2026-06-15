/**
 * Reset a customer conversation so the agent starts fresh — clears BOTH the
 * Redis working state (`agent:{businessId}:{customerPhone}`) AND the DB message
 * history (which the orchestrator replays on a cold load). Use when the agent
 * is echoing a stale reply (e.g. an old mock payment link) instead of acting
 * fresh. Leaves orders/products untouched (just notes any open order).
 *
 * Usage (from backend/):
 *   pnpm exec tsx scripts/reset-conversation.ts                                  # DrippyHub, most recent convo
 *   pnpm exec tsx scripts/reset-conversation.ts <ownerEmail|businessId> [customerPhone]
 */
import 'dotenv/config';
import Redis from 'ioredis';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

async function main(): Promise<void> {
  const bizKey = process.argv[2] ?? 'alt.ho-ah5fmz3@yopmail.com';
  const phoneArg = process.argv[3];

  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL not set');
  if (!redisUrl) throw new Error('REDIS_URL not set');

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  const redis = new Redis(redisUrl);
  try {
    const biz = await prisma.business.findFirst({
      where: { OR: [{ ownerEmail: bizKey }, { id: bizKey }] },
      select: { id: true, businessName: true },
    });
    if (!biz) throw new Error(`No business found for "${bizKey}"`);

    const convo = await prisma.conversation.findFirst({
      where: { businessId: biz.id, ...(phoneArg ? { customerPhone: phoneArg } : {}) },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, customerPhone: true },
    });
    if (!convo) {
      console.log(`No conversation found for ${biz.businessName}. Nothing to reset.`);
      return;
    }

    const stateKey = `agent:${biz.id}:${convo.customerPhone}`;
    const delKeys = await redis.del(stateKey);
    const delMsgs = await prisma.message.deleteMany({ where: { conversationId: convo.id } });

    const openOrders = await prisma.order.count({
      where: { businessId: biz.id, customerPhone: convo.customerPhone, paymentStatus: 'PENDING' },
    });

    console.log(`\n✓ Reset conversation for ${biz.businessName} · customer ${convo.customerPhone}`);
    console.log(`  Redis state key deleted : ${stateKey} (${delKeys} key)`);
    console.log(`  DB messages deleted     : ${delMsgs.count}`);
    console.log(`  Open (PENDING) orders   : ${openOrders} (left intact — harmless; they stay unpaid)`);
    console.log(`\n  Next inbound message starts a clean thread → a brand-new order → a real checkout link.\n`);
  } finally {
    await prisma.$disconnect();
    redis.disconnect();
  }
}

main().catch((err) => { console.error(String(err)); process.exit(1); });
