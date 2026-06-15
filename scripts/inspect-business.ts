/**
 * Read-only snapshot of a single Business so we can tell whether it's ready to
 * be exercised by the customer agent (WhatsApp wiring, catalog, payment
 * subaccount, AI personality). Does NOT mutate anything.
 *
 * Usage (from backend/):
 *   pnpm exec tsx scripts/inspect-business.ts <ownerEmail | businessId>
 *   pnpm exec tsx scripts/inspect-business.ts alt.ho-ah5fmz3@yopmail.com
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

const key = process.argv[2];

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (backend/.env).');
  if (!key) throw new Error('Pass an ownerEmail or businessId as the first arg.');

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });

  try {
    const biz = await prisma.business.findFirst({
      where: { OR: [{ ownerEmail: key }, { id: key }] },
    });
    if (!biz) {
      console.error(`No business found for "${key}".`);
      process.exit(1);
    }

    const productCount = await prisma.product.count({ where: { businessId: biz.id } });
    const sampleProducts = await prisma.product.findMany({
      where: { businessId: biz.id },
      take: 8,
      orderBy: { createdAt: 'asc' },
      select: { name: true, price: true, stockCount: true, category: true },
    });
    const convoCount = await prisma.conversation.count({ where: { businessId: biz.id } });

    const show = (k: string, v: unknown) =>
      console.log(`  ${k.padEnd(26)}: ${v === null || v === undefined ? '∅ (null)' : String(v)}`);

    console.log(`\n=== ${biz.businessName}  (owner: ${biz.ownerName}) ===\n`);
    show('businessId', biz.id);
    show('ownerEmail', biz.ownerEmail);
    show('ownerPhone', biz.ownerPhone);
    show('country', biz.country);
    show('businessType', (biz as Record<string, unknown>).businessType);
    show('inventoryMode', (biz as Record<string, unknown>).inventoryMode);
    show('isLive', biz.isLive);
    show('onboardingStatus', (biz as Record<string, unknown>).onboardingStatus);
    console.log('  --- WhatsApp wiring ---');
    show('whatsappPhoneNumberId', biz.whatsappPhoneNumberId);
    show('whatsappWabaId', (biz as Record<string, unknown>).whatsappWabaId);
    show('whatsappTokenEnc?', biz.whatsappTokenEnc ? `set (${biz.whatsappTokenEnc.length} chars)` : null);
    console.log('  --- Payments ---');
    show('flutterwaveSubaccountId', (biz as Record<string, unknown>).flutterwaveSubaccountId);
    show('revenueSharePercent', (biz as Record<string, unknown>).revenueSharePercent);
    show('vatRegistered', (biz as Record<string, unknown>).vatRegistered);
    console.log('  --- AI personality ---');
    show('aiGreeting', biz.aiGreeting);
    show('aiTone', (biz as Record<string, unknown>).aiTone);
    show('faq?', (biz as Record<string, unknown>).faq ? `set (${Object.keys((biz as Record<string, Record<string, unknown>>).faq ?? {}).length} entries)` : null);
    show('customInstructions?', (biz as Record<string, unknown>).customInstructions ? 'set' : null);
    show('shippingEnabled', (biz as Record<string, unknown>).shippingEnabled);
    console.log('  --- Activity ---');
    show('products', productCount);
    show('conversations', convoCount);

    if (sampleProducts.length) {
      console.log('\n  Catalog sample:');
      for (const p of sampleProducts) {
        console.log(
          `     - ${String(p.name).padEnd(34)} ₦${String(p.price).padStart(8)}  stock=${p.stockCount}  [${p.category ?? '-'}]`,
        );
      }
    }
    console.log('');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
