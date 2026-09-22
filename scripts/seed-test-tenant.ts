/**
 * Seed a local TEST tenant (a "shoe shop" business) + inventory so the
 * LangGraph customer agent can be exercised end-to-end without Meta.
 *
 * Pairs with `pnpm test:webhook <phoneNumberId> <fromPhone> "<text>"` which
 * injects a signed inbound message, and with WHATSAPP_DEV_LOG_ONLY=true so the
 * agent's reply is logged instead of sent to Meta.
 *
 * Idempotent: upserts the business by ownerEmail and resets its product list.
 * Runs against the local DATABASE_URL from .env. Does NOT need the app running.
 *
 * Usage (from backend/):
 *   pnpm run seed:test
 *   WA_PHONE_NUMBER_ID=999 WA_TEST_TOKEN=EAAB... pnpm run seed:test   # for real Meta send
 */
import 'dotenv/config';
import { createCipheriv, randomBytes } from 'node:crypto';
import { hash } from 'bcryptjs';
import { PrismaPg } from '@prisma/adapter-pg';

// Use the generated Prisma client (Prisma 7 TS client), NOT @prisma/client.
import { PrismaClient } from '../src/generated/prisma/client';

// AES-256-GCM matching EncryptionService wire format:
//   base64( IV(12) || AUTH_TAG(16) || CIPHERTEXT ), key = base64-decode(ENCRYPTION_KEY)
function encryptToken(plaintext: string, keyB64: string): string {
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) {
    throw new Error('ENCRYPTION_KEY must decode (base64) to exactly 32 bytes');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, ciphertext]).toString('base64');
}

// Distinct from any existing tenant (e.g. the prior "Jane Stores" demo used
// 123456789012345). Override with WA_PHONE_NUMBER_ID for a real Meta test number.
const PHONE_NUMBER_ID = process.env.WA_PHONE_NUMBER_ID ?? '555000111222333';
const WA_TOKEN = process.env.WA_TEST_TOKEN ?? 'PLACEHOLDER_DEV_TOKEN_use_WHATSAPP_DEV_LOG_ONLY';
const OWNER_EMAIL = process.env.TEST_OWNER_EMAIL ?? 'shoeshop@test.local';
const OWNER_PHONE = process.env.TEST_OWNER_PHONE ?? '2348000000001';
const PASSWORD = process.env.TEST_PASSWORD ?? 'Test1234!';

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  const encKey = process.env.ENCRYPTION_KEY;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (backend/.env).');
  if (!encKey) throw new Error('ENCRYPTION_KEY is not set (backend/.env).');

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });

  try {
    const passwordHash = await hash(PASSWORD, 10);
    const tokenEnc = encryptToken(WA_TOKEN, encKey);

    const biz = await prisma.business.upsert({
      where: { ownerEmail: OWNER_EMAIL },
      update: {
        whatsappPhoneNumberId: PHONE_NUMBER_ID,
        whatsappTokenEnc: tokenEnc,
        isLive: true,
        onboardingStatus: 'LIVE',
        onboardingPath: 'NEW',
        // Mock subaccount so create_payment_link works under FLUTTERWAVE_FORCE_MOCK.
        flutterwaveSubaccountId: process.env.WA_SUBACCOUNT_ID ?? 'RS_MOCK_TEST',
      },
      create: {
        ownerName: 'Test Owner',
        ownerEmail: OWNER_EMAIL,
        ownerPhone: OWNER_PHONE,
        passwordHash,
        businessName: 'Sole Mate Kicks',
        aiGreeting: 'Hey! Welcome to Sole Mate Kicks 👟 How can I help you today?',
        aiTone: 'friendly',
        country: 'NG',
        businessType: 'PRODUCTS',
        inventoryMode: 'MANAGED',
        whatsappPhoneNumberId: PHONE_NUMBER_ID,
        whatsappTokenEnc: tokenEnc,
        isLive: true,
        onboardingStatus: 'LIVE',
        onboardingPath: 'NEW',
        ownerWhatsappVerified: true,
        flutterwaveSubaccountId: process.env.WA_SUBACCOUNT_ID ?? 'RS_MOCK_TEST',
      },
    });

    // Deterministic catalog: reset products on every run.
    await prisma.product.deleteMany({ where: { businessId: biz.id } });
    const products = [
      { name: 'Nike Air Force 1 (White)', price: 45000, stockCount: 50, category: 'Sneakers', sku: 'AF1-WHT' },
      { name: 'Adidas Samba OG (Black)', price: 52000, stockCount: 30, category: 'Sneakers', sku: 'SAMBA-OG' },
      { name: 'Converse Chuck 70 (Cream)', price: 28000, stockCount: 100, category: 'Sneakers', sku: 'CHUCK70' },
      { name: 'Nike Air Max 90 (Grey)', price: 68000, stockCount: 8, category: 'Sneakers', sku: 'AM90' }, // low stock — tests "buy 20" > available
      { name: 'Classic Leather Derby (Brown)', price: 35000, stockCount: 200, category: 'Formal', sku: 'DERBY-BRN' },
    ];
    await prisma.product.createMany({
      data: products.map((p) => ({ ...p, businessId: biz.id })),
    });

    console.log('\n✓ Test tenant seeded\n');
    console.log('  businessId            :', biz.id);
    console.log('  businessName          :', biz.businessName);
    console.log('  whatsappPhoneNumberId :', biz.whatsappPhoneNumberId);
    console.log('  isLive                :', biz.isLive);
    console.log('  dashboard login       :', OWNER_EMAIL, '/', PASSWORD);
    console.log('  products              :');
    for (const p of products) {
      console.log(`     - ${p.name.padEnd(32)} ₦${String(p.price).padStart(6)}  stock=${p.stockCount}`);
    }
    console.log('\n  Next — inject a customer message (backend must be running):');
    console.log(`    pnpm test:webhook ${biz.whatsappPhoneNumberId} 2348012345678 "I want to buy 20 shoes"\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
