import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { WhatsappRecipientPolicyService } from '../src/whatsapp/whatsapp-recipient-policy.service';
import { WhatsappPolicyBlockedException } from '../src/whatsapp/whatsapp-recipient-policy.types';
import type { PrismaService } from '../src/common/services/prisma.service';

// Deliberately accepts only the local development database. Never load .env or
// send WhatsApp/model/email requests, and always roll back synthetic state.
async function main() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Local database required');
  assert.equal(url.pathname, '/whatsapp_agent', 'Expected local development database');
  globalThis.fetch = async () => { throw new Error('Unexpected network request in DB-only check'); };
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
  const sender = `policy-check-${randomUUID()}`;
  const to = '+2348000000001';
  const rollback = new Error('ROLLBACK_POLICY_CHECK');
  try {
    try {
      await prisma.$transaction(async (tx) => {
        const policy = new WhatsappRecipientPolicyService(tx as unknown as PrismaService);
        const now = Date.now();
        const context = { phoneNumberId: sender, to, messageType: 'text' as const };
        const blocked = (reason: string) => (error: unknown) =>
          error instanceof WhatsappPolicyBlockedException && error.reason === reason;
        await policy.recordInbound(sender, to, new Date(now - 60_000));
        await policy.assertCanSend(context);
        await assert.rejects(policy.assertCanSend({ ...context, purpose: 'proactive' }), blocked('opt_in_required'));
        await policy.setSubscription(sender, to, true, new Date(now - 10_000));
        await policy.assertCanSend({ ...context, purpose: 'proactive' });
        await policy.setSubscription(sender, to, false, new Date(now - 5_000));
        await policy.recordInbound(sender, to, new Date(now));
        await assert.rejects(policy.assertCanSend(context), blocked('opted_out'));
        await policy.setSubscription(sender, to, true, new Date(now - 6_000));
        await assert.rejects(policy.assertCanSend(context), blocked('opted_out'));
        await policy.setSubscription(sender, to, true, new Date(now));
        await policy.assertCanSend({ ...context, purpose: 'proactive' });
        await assert.rejects(policy.assertCanSend({ ...context, phoneNumberId: `${sender}-other` }), blocked('window_closed'));
        await policy.recordInbound(`${sender}-expired`, to, new Date(now - 24 * 60 * 60 * 1_000));
        await assert.rejects(policy.assertCanSend({ ...context, phoneNumberId: `${sender}-expired` }), blocked('window_closed'));
        throw rollback;
      }, { maxWait: 10_000, timeout: 20_000 });
    } catch (error) {
      if (error !== rollback) throw error;
    }
    assert.equal(await prisma.whatsappRecipientState.count({ where: { phoneNumberId: { startsWith: sender } } }), 0);
    console.log('Policy DB integration passed; synthetic rows were rolled back.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(() => {
  console.error('Policy DB integration failed; check local database availability and migration status.');
  process.exitCode = 1;
});
