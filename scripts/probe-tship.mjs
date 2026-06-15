/**
 * Terminal Africa (TShip) sandbox integration probe.
 *
 * Runs the EXACT documented quote flow that `src/shipping/providers/
 * terminal.provider.ts` uses — packaging → addresses → parcel → rates — against
 * the sandbox, so we can confirm the integration works without standing up the
 * whole app (Meta/Flutterwave/DB). It STOPS at getting rates (a read) — it does
 * NOT create a shipment or arrange a pickup, so no sandbox wallet is spent and
 * no courier is ever involved.
 *
 * Usage (from backend/):  node scripts/probe-tship.mjs
 * Reads TERMINAL_AFRICA_SECRET_KEY + TERMINAL_AFRICA_SANDBOX from .env.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadEnv() {
  const env = {};
  try {
    const raw = readFileSync(join(__dirname, '..', '.env'), 'utf8');
    for (const line of raw.split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/\r$/, '').replace(/^["']|["']$/g, '');
    }
  } catch {
    /* fall back to process.env */
  }
  return { ...env, ...process.env };
}

const env = loadEnv();
const KEY = env.TERMINAL_AFRICA_SECRET_KEY;
const SANDBOX = String(env.TERMINAL_AFRICA_SANDBOX ?? 'true') !== 'false';
const BASE = SANDBOX
  ? 'https://sandbox.terminal.africa/v1'
  : 'https://api.terminal.africa/v1';

if (!KEY) {
  console.error('No TERMINAL_AFRICA_SECRET_KEY in .env — aborting.');
  process.exit(1);
}

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  const ok = res.ok && (json.status === true || json.status === 'success');
  console.log(`  ${method} ${path} -> HTTP ${res.status} ${ok ? 'OK' : 'FAIL'}${json.message ? ` (${json.message})` : ''}`);
  if (!ok) {
    console.log('  body:', JSON.stringify(json).slice(0, 500));
    throw new Error(`step failed: ${method} ${path}`);
  }
  return json.data;
}

const addr = (over) => ({
  first_name: 'Test',
  last_name: 'Seller',
  email: 'seller@example.com',
  phone: '+2348012345678',
  line1: '15 Adeola Odeku Street',
  city: 'Lagos',
  state: 'Lagos',
  country: 'NG',
  zip: '101233',
  ...over,
});

console.log(`\nTShip probe → ${BASE}  (sandbox=${SANDBOX})\n`);

const pkg = await call('POST', '/packaging', {
  name: 'Probe Box',
  type: 'box',
  length: 30,
  width: 25,
  height: 15,
  size_unit: 'cm',
  weight: 0.1,
  weight_unit: 'kg',
});
const packagingId = pkg.packaging_id ?? pkg._id ?? pkg.id;

const pickup = await call('POST', '/addresses', addr());
const delivery = await call(
  'POST',
  '/addresses',
  addr({ line1: '1 Ozumba Mbadiwe Avenue', first_name: 'Test', last_name: 'Buyer' }),
);
const pickupId = pickup.address_id ?? pickup._id ?? pickup.id;
const deliveryId = delivery.address_id ?? delivery._id ?? delivery.id;

const parcel = await call('POST', '/parcels', {
  description: 'Probe shipment',
  weight_unit: 'kg',
  packaging: packagingId,
  items: [
    {
      name: 'Sneaker',
      description: 'Sneaker',
      type: 'parcel',
      quantity: 1,
      weight: 0.8,
      value: 50000,
      currency: 'NGN',
    },
  ],
});
const parcelId = parcel.parcel_id ?? parcel._id ?? parcel.id;

const rates = await call(
  'GET',
  `/rates/shipment?pickup_address=${pickupId}&delivery_address=${deliveryId}&parcel_id=${parcelId}&currency=NGN`,
);

const list = Array.isArray(rates) ? rates : (rates?.rates ?? []);
console.log(`\nRates returned: ${list.length}`);
for (const r of list.slice(0, 8)) {
  console.log(
    `  • ${r.carrier_name ?? '?'} ${r.carrier_rate_description ?? ''} — ${r.amount} ${r.currency} (${r.delivery_time ?? 'n/a'})`,
  );
}
console.log('\nDone. Integration flow reached live rates against the sandbox.\n');
