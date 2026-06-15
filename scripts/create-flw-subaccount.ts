/**
 * Create a REAL Flutterwave *sandbox* subaccount for a business and wire its
 * RS_... id onto Business.flutterwaveSubaccountId, so createOrderPaymentLink
 * produces a real, clickable checkout.flutterwave.com link (split included)
 * instead of the mock placeholder.
 *
 * Calls the live v3 API directly (not via the provider) so it works regardless
 * of FLUTTERWAVE_FORCE_MOCK. Uses the TEST secret key in .env → sandbox only.
 *
 * Flutterwave test bank (verified 2026-06): account_bank "044" (Access Bank),
 * account_number "0690000037" (range 0690000031–0690000041). A real account
 * number errors in test mode. Override via WIRE_BANK_CODE / WIRE_ACCOUNT_NUMBER.
 *
 * Usage (from backend/):
 *   pnpm exec tsx scripts/create-flw-subaccount.ts                  # DrippyHub
 *   pnpm exec tsx scripts/create-flw-subaccount.ts <ownerEmail|id>
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

async function main(): Promise<void> {
  const key = process.argv.find((a, i) => i >= 2 && !a.startsWith('--')) ?? 'alt.ho-ah5fmz3@yopmail.com';
  const databaseUrl = process.env.DATABASE_URL;
  const secret = process.env.FLUTTERWAVE_SECRET_KEY;
  if (!databaseUrl) throw new Error('DATABASE_URL not set');
  if (!secret) throw new Error('FLUTTERWAVE_SECRET_KEY not set');
  if (!secret.includes('TEST')) {
    throw new Error(`Refusing to run: FLUTTERWAVE_SECRET_KEY is not a TEST key (${secret.slice(0, 12)}…). This script is sandbox-only.`);
  }

  const bankCode = process.env.WIRE_BANK_CODE ?? '044';
  const accountNumber = process.env.WIRE_ACCOUNT_NUMBER ?? '0690000037';

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  try {
    const biz = await prisma.business.findFirst({
      where: { OR: [{ ownerEmail: key }, { id: key }] },
      select: { id: true, businessName: true, ownerEmail: true, ownerPhone: true, country: true, revenueSharePercent: true, flutterwaveSubaccountId: true },
    });
    if (!biz) throw new Error(`No business found for "${key}"`);
    console.log(`Target: ${biz.businessName} (${biz.id})  current subaccount: ${biz.flutterwaveSubaccountId}`);

    const payload = {
      account_bank: bankCode,
      account_number: accountNumber,
      business_name: biz.businessName,
      business_mobile: biz.ownerPhone,
      business_email: biz.ownerEmail,
      country: (biz.country ?? 'NG').toUpperCase(),
      split_type: 'percentage',
      split_value: biz.revenueSharePercent / 100, // 0.05 = platform takes 5%
    };

    const res = await fetch('https://api.flutterwave.com/v3/subaccounts', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      status?: string; message?: string; data?: { subaccount_id?: string; id?: number };
    };
    if (!res.ok || json.status === 'error' || !json.data?.subaccount_id) {
      throw new Error(`Flutterwave subaccount creation failed (${res.status}): ${json.message ?? JSON.stringify(json)}`);
    }

    const subaccountId = json.data.subaccount_id;
    await prisma.business.update({
      where: { id: biz.id },
      data: {
        flutterwaveSubaccountId: subaccountId,
        bankName: 'Access Bank (test)',
        bankAccountLast4: accountNumber.slice(-4),
      },
    });

    console.log(`\n✓ Sandbox subaccount created + wired:`);
    console.log('  subaccount_id :', subaccountId);
    console.log('  numeric id    :', json.data.id);
    console.log('\n  Now set FLUTTERWAVE_FORCE_MOCK=false in .env and restart the backend.');
    console.log('  The next payment link the agent generates will be a real sandbox checkout URL.\n');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => { console.error(String(err)); process.exit(1); });
