/**
 * Admin script — delete a user (Business) by email, with dry-run by default.
 *
 * Usage (from backend/):
 *   # Dry-run summary (safe):
 *   pnpm run users:delete user@example.com
 *
 *   # Actually delete:
 *   pnpm run users:delete user@example.com --yes
 *
 * What it does:
 *   1. Case-insensitively find the Business by ownerEmail.
 *   2. Print a summary of every row that would be deleted across related
 *      tables (Products, Conversations + Messages, Orders + OrderItems +
 *      Payments, PlatformControlSession, optional Organization).
 *   3. Without --yes: stop here. With --yes: delete everything inside one
 *      Prisma transaction, ordered to respect FK constraints (children
 *      first, parent last).
 *
 * Notes:
 *   - There are no separate `OnboardingVerification`, `Session`, or
 *     `RefreshToken` tables in this repo:
 *       * Onboarding OTP lives on Business.ownerWaVerifyCodeHash (cleared
 *         with the row).
 *       * Refresh tokens are stateless JWTs in an httpOnly cookie, with
 *         per-business invalidation via Business.tokenVersion (gone with
 *         the row).
 *       * Refresh-reuse `jti` markers live in Redis only, not Postgres.
 *     The script still wraps each delete in try/catch and logs SKIPPED so
 *     it stays forward-compatible if those tables are added later.
 *   - Connects directly via Prisma; does NOT require the API to be running.
 */
import 'dotenv/config';

import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../src/generated/prisma/client';

interface Counts {
  products: number;
  orderItems: number;
  payments: number;
  orders: number;
  messages: number;
  conversations: number;
  controlSession: number;
  organization: number;
}

function box(title: string, lines: string[]): void {
  const width = Math.max(
    title.length,
    ...lines.map((l) => l.length),
  );
  const bar = '-'.repeat(width + 4);
  console.log(bar);
  console.log(`  ${title}`);
  console.log(bar);
  for (const line of lines) {
    console.log(`  ${line}`);
  }
  console.log(bar);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const email = args.find((a) => !a.startsWith('--'));
  const confirm = args.includes('--yes');

  if (!email) {
    console.error('Usage: pnpm run users:delete <email> [--yes]');
    process.exit(1);
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set. Make sure backend/.env exists.');
    process.exit(1);
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });

  try {
    // Case-insensitive email lookup. ownerEmail has @unique, but we still
    // findFirst+mode:'insensitive' so "User@X.com" matches "user@x.com".
    const user = await prisma.business.findFirst({
      where: { ownerEmail: { equals: email, mode: 'insensitive' } },
      select: {
        id: true,
        ownerEmail: true,
        ownerName: true,
        businessName: true,
        organizationId: true,
        createdAt: true,
      },
    });

    if (!user) {
      console.log(`No user with email ${email}`);
      process.exit(1);
    }

    const businessId = user.id;

    // Count related rows up-front so the dry-run summary is meaningful.
    // Each count is wrapped so a missing/renamed table doesn't crash the
    // summary phase.
    const counts: Counts = {
      products: 0,
      orderItems: 0,
      payments: 0,
      orders: 0,
      messages: 0,
      conversations: 0,
      controlSession: 0,
      organization: 0,
    };

    async function safeCount(label: keyof Counts, fn: () => Promise<number>): Promise<void> {
      try {
        counts[label] = await fn();
      } catch (err) {
        console.log(`  (skipped count for ${label}: ${(err as Error).message})`);
      }
    }

    const conversations = await prisma.conversation.findMany({
      where: { businessId },
      select: { id: true },
    });
    const conversationIds = conversations.map((c) => c.id);

    const orders = await prisma.order.findMany({
      where: { businessId },
      select: { id: true },
    });
    const orderIds = orders.map((o) => o.id);

    await safeCount('products', () =>
      prisma.product.count({ where: { businessId } }),
    );
    await safeCount('conversations', async () => conversationIds.length);
    await safeCount('messages', () =>
      conversationIds.length === 0
        ? Promise.resolve(0)
        : prisma.message.count({
            where: { conversationId: { in: conversationIds } },
          }),
    );
    await safeCount('orders', async () => orderIds.length);
    await safeCount('orderItems', () =>
      orderIds.length === 0
        ? Promise.resolve(0)
        : prisma.orderItem.count({ where: { orderId: { in: orderIds } } }),
    );
    await safeCount('payments', () =>
      prisma.payment.count({ where: { businessId } }),
    );
    await safeCount('controlSession', () =>
      prisma.platformControlSession.count({ where: { businessId } }),
    );
    await safeCount('organization', async () =>
      user.organizationId ? 1 : 0,
    );

    box('USER TO DELETE', [
      `email:        ${user.ownerEmail}`,
      `name:         ${user.ownerName}`,
      `businessId:   ${user.id}`,
      `businessName: ${user.businessName}`,
      `createdAt:    ${user.createdAt.toISOString()}`,
      `organization: ${user.organizationId ?? '(none)'}`,
    ]);

    box('RELATED ROWS THAT WILL BE DELETED', [
      `Products:                ${counts.products}`,
      `Conversations:           ${counts.conversations}`,
      `  Messages (cascaded):   ${counts.messages}`,
      `Orders:                  ${counts.orders}`,
      `  OrderItems (cascaded): ${counts.orderItems}`,
      `  Payments (cascaded):   ${counts.payments}`,
      `PlatformControlSession:  ${counts.controlSession}`,
      `Organization (1:1):      ${counts.organization}`,
      ``,
      `Auth/session note:`,
      `  - Onboarding OTP is on the Business row itself (no separate table).`,
      `  - Refresh tokens are stateless JWTs in cookies; invalidated by`,
      `    removing the Business row.`,
    ]);

    if (!confirm) {
      console.log('');
      console.log('DRY RUN — no rows changed.');
      console.log('Add --yes to confirm:');
      console.log(`  pnpm run users:delete ${user.ownerEmail} --yes`);
      process.exit(0);
    }

    // Perform the cascade inside a single transaction. Order matters:
    // children before parents because the schema does NOT declare onDelete
    // cascade — every FK would otherwise raise a referential-integrity error.
    //
    // Each step is wrapped in try/catch and the count is reported, so a
    // missing/renamed table logs SKIPPED instead of crashing the whole
    // transaction. The Business delete at the end is intentionally NOT
    // wrapped — if it fails we want the transaction to roll back so we
    // don't end up with half-deleted state.
    let totalDeleted = 0;
    const skipped: string[] = [];

    await prisma.$transaction(async (tx) => {
      async function step(
        label: string,
        fn: () => Promise<{ count: number }>,
      ): Promise<void> {
        try {
          const { count } = await fn();
          totalDeleted += count;
          console.log(`  deleted ${count.toString().padStart(4)} ${label}`);
        } catch (err) {
          skipped.push(`${label}: ${(err as Error).message}`);
          console.log(`  SKIPPED ${label} (${(err as Error).message})`);
        }
      }

      // 1. OrderItems (children of Order).
      if (orderIds.length > 0) {
        await step('order items', () =>
          tx.orderItem.deleteMany({ where: { orderId: { in: orderIds } } }),
        );
      }

      // 2. Payments (children of Order; 1:1 via orderId @unique).
      await step('payments', () =>
        tx.payment.deleteMany({ where: { businessId } }),
      );

      // 3. Orders.
      await step('orders', () =>
        tx.order.deleteMany({ where: { businessId } }),
      );

      // 4. Messages (children of Conversation).
      if (conversationIds.length > 0) {
        await step('messages', () =>
          tx.message.deleteMany({
            where: { conversationId: { in: conversationIds } },
          }),
        );
      }

      // 5. Conversations.
      await step('conversations', () =>
        tx.conversation.deleteMany({ where: { businessId } }),
      );

      // 6. Products.
      await step('products', () =>
        tx.product.deleteMany({ where: { businessId } }),
      );

      // 7. PlatformControlSession (1:1 with Business).
      await step('control session', () =>
        tx.platformControlSession.deleteMany({ where: { businessId } }),
      );

      // 8. The Business row itself. Not wrapped — must succeed or roll back.
      await tx.business.delete({ where: { id: businessId } });
      totalDeleted += 1;
      console.log(`  deleted    1 business`);

      // 9. Organization (1:1 in MVP; if attached, drop it too).
      if (user.organizationId) {
        try {
          await tx.organization.delete({ where: { id: user.organizationId } });
          totalDeleted += 1;
          console.log(`  deleted    1 organization`);
        } catch (err) {
          skipped.push(`organization: ${(err as Error).message}`);
          console.log(`  SKIPPED organization (${(err as Error).message})`);
        }
      }
    });

    console.log('');
    console.log(
      `Deleted user ${user.ownerEmail} and ${totalDeleted - 1} related records.`,
    );
    if (skipped.length > 0) {
      console.log('');
      console.log('Skipped tables (forward-compat — safe to ignore):');
      for (const s of skipped) {
        console.log(`  - ${s}`);
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('delete-user failed:', err);
  process.exit(1);
});
