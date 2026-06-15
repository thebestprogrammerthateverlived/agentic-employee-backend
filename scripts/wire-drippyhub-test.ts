/**
 * Wire a Business for a REAL-WhatsApp (Track B) customer-agent test, then revert
 * when done. Reversible + idempotent + prints before/after. Read DATABASE_URL +
 * ENCRYPTION_KEY + PLATFORM_CONTROL_* from backend/.env.
 *
 * Default target: DrippyHub NG (alt.ho-ah5fmz3@yopmail.com). Override with arg.
 *
 * WIRE (default):
 *   - whatsappPhoneNumberId  ← WIRE_PHONE_NUMBER_ID  (default PLATFORM_CONTROL_PHONE_NUMBER_ID)
 *   - whatsappTokenEnc       ← encrypt(WIRE_TOKEN)   (default PLATFORM_CONTROL_TOKEN)
 *   - whatsappWabaId         ← WIRE_WABA_ID          (default PLATFORM_CONTROL_WABA_ID)
 *   - flutterwaveSubaccountId← WIRE_SUBACCOUNT       (default RS_MOCK_TEST — for mock payment links)
 *   - faq + customInstructions ← starter streetwear FAQ (so Support/FAQ flow is grounded)
 *
 * Usage (from backend/):
 *   pnpm exec tsx scripts/wire-drippyhub-test.ts                       # wire DrippyHub w/ defaults
 *   WIRE_PHONE_NUMBER_ID=123 WIRE_TOKEN=EAAB... pnpm exec tsx scripts/wire-drippyhub-test.ts
 *   pnpm exec tsx scripts/wire-drippyhub-test.ts --revert             # null the WhatsApp wiring back
 *   pnpm exec tsx scripts/wire-drippyhub-test.ts <ownerEmail|id> [--revert]
 *
 * NOTE: if the chosen phone_number_id equals PLATFORM_CONTROL_PHONE_NUMBER_ID,
 * the tenant-resolver short-circuits it to the CONTROL surface — you must also
 * comment out PLATFORM_CONTROL_PHONE_NUMBER_ID in .env for inbound to reach the
 * customer agent. This script warns when that's the case.
 */
import 'dotenv/config';
import { createCipheriv, randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

function encryptToken(plaintext: string, keyB64: string): string {
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY must decode (base64) to 32 bytes');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

const STARTER_FAQ: Record<string, string> = {
  'Do you offer returns or refunds?':
    'Yeah! Unworn items in original packaging can be returned within 7 days of delivery for a refund or exchange. Sale items are final.',
  'How long does delivery take?':
    'Lagos: 1–2 working days. Rest of Nigeria: 2–4 working days. We share a tracking update once your order ships.',
  'How much is delivery?':
    'Lagos is ₦2,500 flat, outside Lagos ₦4,000. Orders over ₦150,000 ship free nationwide.',
  'Are your products original?':
    '100% authentic. Every item is sourced from verified suppliers and quality-checked before it ships.',
  'What are your opening hours?':
    "We're online 24/7 right here; our Lagos pickup spot is open Mon–Sat, 10am–7pm.",
  'How do I pay?':
    "Once you confirm your order we send a secure payment link — card or transfer, your choice.",
};
const STARTER_CUSTOM_INSTRUCTIONS =
  'DrippyHub NG is a Lagos-based streetwear & sneaker store. Keep replies short, hype, and streetwise, but always be clear about price, sizes, and stock. Never invent products, prices, or stock — only quote what the inventory tools return. Free delivery over ₦150,000. Confirm size and quantity before sending a payment link.';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const revert = args.includes('--revert');
  const key = args.find((a) => !a.startsWith('--')) ?? 'alt.ho-ah5fmz3@yopmail.com';

  const databaseUrl = process.env.DATABASE_URL;
  const encKey = process.env.ENCRYPTION_KEY;
  if (!databaseUrl) throw new Error('DATABASE_URL not set');
  if (!encKey) throw new Error('ENCRYPTION_KEY not set');

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  try {
    const biz = await prisma.business.findFirst({
      where: { OR: [{ ownerEmail: key }, { id: key }] },
      select: {
        id: true, businessName: true, whatsappPhoneNumberId: true,
        whatsappWabaId: true, whatsappTokenEnc: true, flutterwaveSubaccountId: true,
        faq: true, customInstructions: true,
      },
    });
    if (!biz) throw new Error(`No business found for "${key}"`);

    console.log(`\nTarget: ${biz.businessName} (${biz.id})`);
    console.log('BEFORE:', {
      whatsappPhoneNumberId: biz.whatsappPhoneNumberId,
      whatsappWabaId: biz.whatsappWabaId,
      whatsappTokenEnc: biz.whatsappTokenEnc ? `set(${biz.whatsappTokenEnc.length})` : null,
      flutterwaveSubaccountId: biz.flutterwaveSubaccountId,
      faq: biz.faq ? 'set' : null,
    });

    if (revert) {
      await prisma.business.update({
        where: { id: biz.id },
        data: {
          whatsappPhoneNumberId: null,
          whatsappTokenEnc: null,
          whatsappWabaId: null,
          whatsappDisplayPhone: null,
          whatsappConnectedAt: null,
        },
      });
      console.log('\n✓ Reverted WhatsApp wiring to null (faq/customInstructions/subaccount left intact).');
      console.log('  Remember to restore PLATFORM_CONTROL_PHONE_NUMBER_ID in .env if you commented it out.\n');
      return;
    }

    const phoneNumberId = process.env.WIRE_PHONE_NUMBER_ID ?? process.env.PLATFORM_CONTROL_PHONE_NUMBER_ID;
    const token = process.env.WIRE_TOKEN ?? process.env.PLATFORM_CONTROL_TOKEN;
    const wabaId = process.env.WIRE_WABA_ID ?? process.env.PLATFORM_CONTROL_WABA_ID ?? null;
    // Opt-in ONLY. Never default — re-running this to refresh the token must not
    // clobber a real Flutterwave subaccount (set via create-flw-subaccount.ts).
    const subaccount = process.env.WIRE_SUBACCOUNT;
    if (!phoneNumberId) throw new Error('No phone_number_id (set WIRE_PHONE_NUMBER_ID or PLATFORM_CONTROL_PHONE_NUMBER_ID)');
    if (!token) throw new Error('No token (set WIRE_TOKEN or PLATFORM_CONTROL_TOKEN)');

    // Guard the @unique routing key: refuse if another business already claims it.
    const clash = await prisma.business.findFirst({
      where: { whatsappPhoneNumberId: phoneNumberId, NOT: { id: biz.id } },
      select: { id: true, businessName: true },
    });
    if (clash) throw new Error(`phone_number_id ${phoneNumberId} already claimed by ${clash.businessName} (${clash.id})`);

    await prisma.business.update({
      where: { id: biz.id },
      data: {
        whatsappPhoneNumberId: phoneNumberId,
        whatsappTokenEnc: encryptToken(token, encKey),
        whatsappWabaId: wabaId,
        whatsappConnectedAt: new Date(),
        // subaccount: opt-in only (don't clobber a real one)
        ...(subaccount ? { flutterwaveSubaccountId: subaccount } : {}),
        // FAQ/instructions: seed only if absent — preserve any later edits
        ...(biz.faq ? {} : { faq: STARTER_FAQ, customInstructions: STARTER_CUSTOM_INSTRUCTIONS }),
      },
    });

    console.log('\n✓ Wired for Track B test (token refreshed):');
    console.log('  whatsappPhoneNumberId :', phoneNumberId);
    console.log('  whatsappWabaId        :', wabaId);
    console.log('  whatsappTokenEnc      : set (encrypted)');
    console.log('  flutterwaveSubaccountId:', subaccount ?? `(unchanged: ${biz.flutterwaveSubaccountId})`);
    console.log('  faq                   :', biz.faq ? '(unchanged)' : '6 entries seeded');

    if (phoneNumberId === process.env.PLATFORM_CONTROL_PHONE_NUMBER_ID) {
      console.log('\n⚠ This phone_number_id EQUALS PLATFORM_CONTROL_PHONE_NUMBER_ID.');
      console.log('  tenant-resolver will route it to the CONTROL surface unless you comment out');
      console.log('  PLATFORM_CONTROL_PHONE_NUMBER_ID in backend/.env. Do that before testing.\n');
    } else {
      console.log('');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
