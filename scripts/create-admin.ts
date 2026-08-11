/**
 * Admin script — provision the (single) super-admin / platform operator.
 *
 * Creates or resets a PlatformAdmin row with a password + a mandatory TOTP
 * secret, then prints a QR to scan into an authenticator app. This is the ONLY
 * way to create an operator (never public signup). Runs against the live
 * DATABASE_URL; does NOT require the NestJS app to be running.
 *
 * Usage (from backend/):
 *   pnpm run admin:create <email> [password]
 * If password is omitted, a strong one is generated and printed once.
 *
 * After running: scan the QR (Google Authenticator / 1Password / Authy), then
 * log in at POST /admin/login with { email, password, code }.
 */
import 'dotenv/config';

import { randomBytes } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import * as bcrypt from 'bcryptjs';
import * as QRCode from 'qrcode';

import { PrismaClient } from '../src/generated/prisma/client';
import { buildTotp, totpUri } from '../src/admin/totp.util';

async function main(): Promise<void> {
  const email = process.argv[2];
  let password = process.argv[3];
  if (!email) {
    console.error('Usage: pnpm run admin:create <email> [password]');
    process.exit(1);
  }
  const generated = !password;
  if (!password) password = randomBytes(12).toString('base64url');

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set. Make sure backend/.env exists.');
    process.exit(1);
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });

  try {
    const normalized = email.toLowerCase().trim();
    const passwordHash = await bcrypt.hash(password, 12);
    const { secret } = buildTotp(normalized);

    const admin = await prisma.platformAdmin.upsert({
      where: { email: normalized },
      create: { email: normalized, passwordHash, totpSecret: secret, totpEnabled: true },
      update: {
        passwordHash,
        totpSecret: secret,
        totpEnabled: true,
        tokenVersion: { increment: 1 }, // invalidate any existing sessions
      },
    });

    const uri = totpUri(normalized, secret);

    console.log(`\n✅ Platform admin ready: ${normalized}  (id ${admin.id})`);
    if (generated) console.log(`\n🔑 Generated password (save it now, shown once): ${password}`);
    console.log('\nScan this in your authenticator app:\n');
    console.log(await QRCode.toString(uri, { type: 'terminal', small: true }));
    console.log(`Manual entry secret: ${secret}`);
    console.log(`otpauth URI: ${uri}`);
    console.log('\nThen log in at POST /admin/login with { email, password, code }.\n');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('create-admin failed:', err);
  process.exit(1);
});
