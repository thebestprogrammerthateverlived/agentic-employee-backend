/**
 * Print the message thread for the test tenant's conversation(s) so you can
 * read the agent's replies after running `pnpm test:webhook`.
 *
 * Usage (from backend/):
 *   pnpm run show:convo                 # most recent conversation of the test shop
 *   pnpm run show:convo 2348012345678   # conversation with a specific customer
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

const OWNER_EMAIL = process.env.TEST_OWNER_EMAIL ?? 'shoeshop@test.local';
const customerArg = process.argv[2];

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (backend/.env).');

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });

  try {
    const biz = await prisma.business.findUnique({
      where: { ownerEmail: OWNER_EMAIL },
      select: { id: true, businessName: true },
    });
    if (!biz) {
      console.error(`No test business found for ${OWNER_EMAIL}. Run: pnpm run seed:test`);
      process.exit(1);
    }

    const convo = await prisma.conversation.findFirst({
      where: {
        businessId: biz.id,
        ...(customerArg ? { customerPhone: customerArg } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
    });

    if (!convo) {
      console.log('No conversation yet. Inject one with pnpm test:webhook.');
      return;
    }

    console.log(`\n${biz.businessName}  ·  customer ${convo.customerPhone}  ·  ${convo.messages.length} messages\n`);
    for (const m of convo.messages) {
      const who = m.role === 'ASSISTANT' ? '🤖 agent' : m.role === 'USER' ? '🙂 customer' : `· ${m.role}`;
      const t = new Date(m.createdAt).toLocaleTimeString();
      console.log(`[${t}] ${who}:`);
      console.log(`    ${String(m.content).replace(/\n/g, '\n    ')}\n`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
