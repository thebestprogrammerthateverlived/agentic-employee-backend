/**
 * Admin script — list all users.
 *
 * Prints a table of every Business (user/tenant) row with the headline fields,
 * sorted newest-first. Runs against the live `DATABASE_URL` from .env. Does
 * NOT require the NestJS app to be running — connects to Postgres directly
 * through the same Prisma client the app uses.
 *
 * Usage (from backend/):
 *   pnpm run users:list
 *
 * Notes:
 *   - This repo's "user" == one `Business` row (single-tenant per account in
 *     MVP; see schema.prisma comments). `isVerified` here means
 *     `ownerWhatsappVerified` (legacy column name — current semantics are
 *     "email/account verified"; see CLAUDE.md "Agent activation model").
 */
import 'dotenv/config';

import { PrismaPg } from '@prisma/adapter-pg';

// Use the generated Prisma client from src/generated/prisma, NOT @prisma/client.
import { PrismaClient } from '../src/generated/prisma/client';

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set. Make sure backend/.env exists.');
    process.exit(1);
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });

  try {
    const users = await prisma.business.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        ownerEmail: true,
        ownerName: true,
        id: true,
        businessName: true,
        ownerPhone: true,
        createdAt: true,
        ownerWhatsappVerified: true,
        onboardingStatus: true,
        isLive: true,
        whatsappDisplayPhone: true,
      },
    });

    if (users.length === 0) {
      console.log('No users found.');
      return;
    }

    // Shape into a printable table. Use a stable column order and short keys
    // so console.table renders something readable in a normal-width terminal.
    const rows = users.map((u) => ({
      email: u.ownerEmail,
      Phone_Number: u.ownerPhone,
      whatsappNumber: u.whatsappDisplayPhone,
      name: u.ownerName,
      businessId: u.id,
      businessName: u.businessName,
      createdAt: u.createdAt.toISOString(),
      isVerified: u.ownerWhatsappVerified,
      onboardingStatus: u.onboardingStatus,
      isLive: u.isLive,
    }));

    console.table(rows);
    console.log('');
    console.log(`Total: ${users.length} user(s)`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('list-users failed:', err);
  process.exit(1);
});
