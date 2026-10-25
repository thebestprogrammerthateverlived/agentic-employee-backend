import { WhatsappRecipientPolicyService } from './whatsapp-recipient-policy.service';
import { WhatsappPolicyBlockedException, type WhatsappRecipientState } from './whatsapp-recipient-policy.types';

const NOW = new Date('2026-10-21T12:00:00.000Z');
const HOUR = 3_600_000;
const phoneNumberId = 'sender-a';
const recipient = '+2348012345678';

// In-memory persistence implements conditional database writes, not policy rules.
function memoryStore() {
  const rows = new Map<string, WhatsappRecipientState>();
  const key = (value: { phoneNumberId: string; recipientPhone: string }) =>
    `${value.phoneNumberId}:${value.recipientPhone}`;
  function matches(row: any, where: any): boolean {
    return Object.entries(where).every(([field, value]: [string, any]) => {
      if (field === 'OR') return value.some((condition: any) => matches(row, condition));
      if (value instanceof Date) return row[field]?.getTime() === value.getTime();
      if (value && typeof value === 'object') {
        if ('lt' in value) return row[field] !== null && row[field] < value.lt;
        throw new Error(`Unsupported store predicate ${field}`);
      }
      return row[field] === value;
    });
  }
  const whatsappRecipientState = {
    findUnique: jest.fn(async ({ where }: any) => rows.get(key(where.phoneNumberId_recipientPhone)) ?? null),
    upsert: jest.fn(async ({ where, create }: any) => {
      const id = key(where.phoneNumberId_recipientPhone);
      if (!rows.has(id)) rows.set(id, {
        ...create, lastInboundAt: null, optedOutAt: null, optedInAt: null, subscriptionChangedAt: null,
      });
      return rows.get(id);
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      let count = 0;
      for (const row of rows.values()) {
        if (matches(row, where)) { Object.assign(row, data); count++; }
      }
      return { count };
    }),
  };
  return { whatsappRecipientState, rows };
}

describe('WhatsappRecipientPolicyService durable permission', () => {
  let store: ReturnType<typeof memoryStore>;
  let service: WhatsappRecipientPolicyService;
  const at = (offset: number) => new Date(NOW.getTime() + offset);
  const context = (messageType: 'text' | 'template' = 'text') => ({ phoneNumberId, to: recipient, messageType });

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    store = memoryStore();
    service = new WhatsappRecipientPolicyService(store as any);
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external fetch'));
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('fails closed for missing durable state with typed reasons', async () => {
    await expect(service.assertCanSend(context())).rejects.toBeInstanceOf(WhatsappPolicyBlockedException);
    await expect(service.assertCanSend(context())).rejects.toMatchObject({ reason: 'window_closed' });
    await expect(service.assertCanSend(context('template'))).rejects.toMatchObject({ reason: 'opt_in_required' });
  });

  it('persists normalized actual inbound time without granting proactive consent', async () => {
    await service.recordInbound(phoneNumberId, '234 801 234 5678', at(-HOUR));
    expect(await service.getState(phoneNumberId, recipient)).toMatchObject({ lastInboundAt: at(-HOUR), optedInAt: null });
    await expect(service.assertCanSend(context())).resolves.toBeUndefined();
    await expect(service.assertCanSend({ ...context(), purpose: 'proactive' })).rejects.toMatchObject({ reason: 'opt_in_required' });
    await expect(service.assertCanSend(context('template'))).rejects.toMatchObject({ reason: 'opt_in_required' });
  });

  it('isolates the window and consent by actual sending number', async () => {
    await service.recordInbound(phoneNumberId, recipient, NOW);
    await service.setSubscription(phoneNumberId, recipient, true, NOW);
    await expect(service.assertCanSend({ ...context(), phoneNumberId: 'sender-b' })).rejects.toMatchObject({ reason: 'window_closed' });
    await expect(service.assertCanSend({ ...context('template'), phoneNumberId: 'sender-b' })).rejects.toMatchObject({ reason: 'opt_in_required' });
  });

  it.each([24 * HOUR, 25 * HOUR])('blocks free-form messages after %sms', async (age) => {
    await service.recordInbound(phoneNumberId, recipient, at(-age));
    await service.setSubscription(phoneNumberId, recipient, true, NOW);
    await expect(service.assertCanSend(context())).rejects.toMatchObject({ reason: 'window_closed' });
    await expect(service.assertCanSend(context('template'))).resolves.toBeUndefined();
  });

  it('allows replies immediately before the strict 24-hour boundary', async () => {
    await service.recordInbound(phoneNumberId, recipient, at(-24 * HOUR + 1));
    await expect(service.assertCanSend(context())).resolves.toBeUndefined();
    jest.advanceTimersByTime(1);
    await expect(service.assertCanSend(context())).rejects.toMatchObject({ reason: 'window_closed' });
  });

  it('never refreshes old or reordered inbound events to processing time', async () => {
    await service.recordInbound(phoneNumberId, recipient, at(-25 * HOUR));
    await expect(service.assertCanSend(context())).rejects.toMatchObject({ reason: 'window_closed' });
    await service.recordInbound(phoneNumberId, recipient, at(-HOUR));
    await service.recordInbound(phoneNumberId, recipient, at(-23 * HOUR));
    expect((await service.getState(phoneNumberId, recipient))?.lastInboundAt).toEqual(at(-HOUR));
  });

  it('preserves signed future skew and rejects distant future or invalid timestamps', async () => {
    await service.recordInbound(phoneNumberId, recipient, at(30_000));
    expect((await service.getState(phoneNumberId, recipient))?.lastInboundAt).toEqual(at(30_000));
    await expect(service.assertCanSend(context())).rejects.toMatchObject({ reason: 'window_closed' });
    await expect(service.recordInbound('future', recipient, at(60_001))).rejects.toMatchObject({ status: 400 });
    await expect(service.recordInbound('future', recipient, new Date('invalid'))).rejects.toMatchObject({ status: 400 });
    expect(await service.getState('future', recipient)).toBeNull();
  });

  it('keeps STOP for replayed equal signed future timestamps as receipt time advances', async () => {
    const signedAt = at(30_000);
    await service.recordInbound(phoneNumberId, recipient, signedAt);
    await service.setSubscription(phoneNumberId, recipient, true, signedAt);
    jest.advanceTimersByTime(1_000);
    await service.setSubscription(phoneNumberId, recipient, false, signedAt);
    jest.advanceTimersByTime(1_000);
    await service.recordInbound(phoneNumberId, recipient, signedAt);
    await service.setSubscription(phoneNumberId, recipient, true, signedAt);
    expect(await service.getState(phoneNumberId, recipient)).toMatchObject({
      lastInboundAt: signedAt, subscriptionChangedAt: signedAt, optedOutAt: signedAt, optedInAt: null,
    });
    await expect(service.assertCanSend(context('template'))).rejects.toMatchObject({ reason: 'opted_out' });
  });

  it('keeps STOP across service restarts and ordinary incoming messages', async () => {
    await service.recordInbound(phoneNumberId, recipient, at(-HOUR));
    await service.setSubscription(phoneNumberId, recipient, true, at(-HOUR));
    await service.setSubscription(phoneNumberId, recipient, false, at(-1_000));
    service = new WhatsappRecipientPolicyService(store as any);
    await service.recordInbound(phoneNumberId, recipient, NOW);
    expect(await service.getState(phoneNumberId, recipient)).toMatchObject({ optedOutAt: at(-1_000), optedInAt: null });
    await expect(service.assertCanSend(context())).rejects.toMatchObject({ reason: 'opted_out' });
    await expect(service.assertCanSend(context('template'))).rejects.toMatchObject({ reason: 'opted_out' });
  });

  it('accepts explicit START after STOP and records renewed consent', async () => {
    await service.recordInbound(phoneNumberId, recipient, NOW);
    await service.setSubscription(phoneNumberId, recipient, false, at(-1_000));
    await service.setSubscription(phoneNumberId, recipient, true, NOW);
    expect(await service.getState(phoneNumberId, recipient)).toMatchObject({ optedOutAt: null, optedInAt: NOW });
    await expect(service.assertCanSend(context('template'))).resolves.toBeUndefined();
    await expect(service.assertCanSend({ ...context(), requireOptIn: true })).resolves.toBeUndefined();
  });

  it('ignores reordered subscription commands and makes STOP win timestamp ties', async () => {
    await service.setSubscription(phoneNumberId, recipient, false, at(-1_000));
    await service.setSubscription(phoneNumberId, recipient, true, at(-2_000));
    await service.setSubscription(phoneNumberId, recipient, true, at(-1_000));
    expect((await service.getState(phoneNumberId, recipient))?.optedOutAt).toEqual(at(-1_000));
    await service.setSubscription(phoneNumberId, recipient, true, NOW);
    await service.setSubscription(phoneNumberId, recipient, false, at(-1_000));
    expect((await service.getState(phoneNumberId, recipient))?.optedInAt).toEqual(NOW);
    await service.setSubscription(phoneNumberId, recipient, false, NOW);
    await expect(service.assertCanSend(context('template'))).rejects.toMatchObject({ reason: 'opted_out' });
  });

  it('fails closed when the durable store cannot be read', async () => {
    store.whatsappRecipientState.findUnique.mockRejectedValue(new Error('database down'));
    await expect(service.assertCanSend(context())).rejects.toMatchObject({ status: 503 });
  });

  it('reports failed writes instead of accepting undurable consent', async () => {
    store.whatsappRecipientState.upsert.mockRejectedValue(new Error('database down'));
    await expect(service.setSubscription(phoneNumberId, recipient, true, NOW)).rejects.toMatchObject({ status: 503 });
    await expect(service.recordInbound(phoneNumberId, recipient, NOW)).rejects.toMatchObject({ status: 503 });
  });
});
