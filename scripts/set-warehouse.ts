/**
 * Dev helper: set a business's pickup/warehouse address (the shipping ORIGIN)
 * in one command, instead of clicking through Settings → Shipping for every
 * test seller. Optionally flips `shippingEnabled` on at the same time.
 *
 * Any field you omit falls back to a sensible default (the business's own name,
 * the owner's phone, and a complete Lagos test address) so a bare call produces
 * a shippable warehouse immediately. Override any field with a flag.
 *
 * Usage (from backend/):
 *   pnpm exec tsx scripts/set-warehouse.ts <ownerEmail|businessId> [--enable]
 *   pnpm exec tsx scripts/set-warehouse.ts owner@example.com \
 *     --name="Main Store" --phone=+2348012345678 \
 *     --line1="15 Adeola Odeku St" --city=Lagos --state=Lagos --country=NG --enable
 *
 * Flags: --name --phone --email --line1 --line2 --city --state --country --postal --enable
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

function parseArgs(argv: string[]): {
  key?: string;
  flags: Record<string, string>;
  enable: boolean;
} {
  let key: string | undefined;
  const flags: Record<string, string> = {};
  let enable = false;
  for (const a of argv) {
    if (a === '--enable') {
      enable = true;
    } else if (a.startsWith('--')) {
      const [k, ...rest] = a.slice(2).split('=');
      flags[k] = rest.join('=');
    } else if (!key) {
      key = a;
    }
  }
  return { key, flags, enable };
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (backend/.env).');

  const { key, flags, enable } = parseArgs(process.argv.slice(2));
  if (!key) {
    throw new Error('Pass an ownerEmail or businessId as the first arg.');
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });

  try {
    const biz = await prisma.business.findFirst({
      where: { OR: [{ ownerEmail: key }, { id: key }] },
      select: {
        id: true,
        businessName: true,
        ownerName: true,
        ownerEmail: true,
        ownerPhone: true,
        country: true,
      },
    });
    if (!biz) {
      console.error(`No business found for "${key}".`);
      process.exit(1);
    }

    const data = {
      warehouseName: flags.name ?? biz.businessName,
      warehousePhone: flags.phone ?? biz.ownerPhone,
      warehouseEmail: flags.email ?? biz.ownerEmail,
      warehouseLine1: flags.line1 ?? '15 Adeola Odeku Street',
      warehouseLine2: flags.line2 ?? null,
      warehouseCity: flags.city ?? 'Lagos',
      warehouseState: flags.state ?? 'Lagos',
      warehouseCountry: (flags.country ?? biz.country ?? 'NG').toUpperCase(),
      warehousePostalCode: flags.postal ?? '101233',
      ...(enable ? { shippingEnabled: true } : {}),
    };

    await prisma.business.update({ where: { id: biz.id }, data });

    console.log(`\nWarehouse set for ${biz.businessName} (${biz.id}):`);
    for (const [k, v] of Object.entries(data)) {
      console.log(`  ${k.padEnd(20)}: ${v === null ? '∅' : String(v)}`);
    }
    if (!enable) {
      console.log(
        '\nNote: shippingEnabled was NOT changed. Re-run with --enable to turn shipping on.',
      );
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
