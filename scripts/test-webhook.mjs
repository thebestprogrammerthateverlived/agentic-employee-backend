#!/usr/bin/env node
// Local webhook smoke test. Sends a properly-signed POST to /webhook/whatsapp
// using META_APP_SECRET so the WhatsappSignatureGuard accepts it. Pretends to
// be Meta. Useful for verifying P2 end-to-end without ngrok / Meta sandbox.
//
// Usage: pnpm test:webhook [phoneNumberId] [from] [text]

import 'dotenv/config';
import { createHmac } from 'node:crypto';

const PORT = process.env.PORT ?? '3000';
const APP_SECRET = process.env.META_APP_SECRET;

if (!APP_SECRET) {
  console.error('✗ META_APP_SECRET missing in .env');
  console.error('  Add a test value (≥20 chars), e.g.:');
  console.error('  META_APP_SECRET=local_dev_app_secret_at_least_20_chars');
  process.exit(1);
}

const [, , phoneNumberId = '123456789012345', from = '2348012345678', text = 'hi there'] =
  process.argv;

const wamid = `wamid.test_${Date.now()}`;

const payload = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'TEST_WABA_ID',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: {
              display_phone_number: '15550001111',
              phone_number_id: phoneNumberId,
            },
            contacts: [{ profile: { name: 'Test Sender' }, wa_id: from }],
            messages: [
              {
                from,
                id: wamid,
                timestamp: String(Math.floor(Date.now() / 1000)),
                type: 'text',
                text: { body: text },
              },
            ],
          },
        },
      ],
    },
  ],
};

const rawBody = JSON.stringify(payload);
const signature = `sha256=${createHmac('sha256', APP_SECRET).update(rawBody).digest('hex')}`;

console.log(`→ POST http://localhost:${PORT}/webhook/whatsapp`);
console.log(`  X-Hub-Signature-256: ${signature.slice(0, 30)}...`);
console.log(`  phone_number_id: ${phoneNumberId}  from: ${from}  id: ${wamid}`);

const start = Date.now();
const res = await fetch(`http://localhost:${PORT}/webhook/whatsapp`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Hub-Signature-256': signature,
  },
  body: rawBody,
});
const elapsed = Date.now() - start;

const body = await res.text();
console.log(`← ${res.status} ${res.statusText} in ${elapsed}ms`);
console.log(`  body: ${body}`);

if (elapsed > 5000) {
  console.error('✗ Response exceeded 5s — would cause Meta retries (curveball #3)');
  process.exit(1);
}
if (res.status !== 200) {
  process.exit(1);
}
console.log('✓ Webhook accepted, signature valid, replied within 5s');
