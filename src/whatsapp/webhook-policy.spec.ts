import { WhatsappWebhookController } from './webhook.controller';

describe('WhatsApp inbound recipient policy', () => {
  const phone = '+2348000000001';
  const at = new Date('2026-10-21T10:00:00Z');
  const body = (text: string, timestamp = String(at.getTime() / 1000)) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba-test', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: 'sender-a', display_phone_number: '2348000000000' },
      messages: [{ from: phone, id: 'wamid.test', timestamp, type: 'text', text: { body: text } }],
    } }] }],
  });

  function setup(kind: 'control' | 'tenant' = 'control') {
    const queue = { enqueue: jest.fn(), enqueueTenantDebounced: jest.fn() };
    const policy = {
      recordInbound: jest.fn(),
      setSubscription: jest.fn(),
      getState: jest.fn().mockResolvedValue(null),
    };
    const events = { record: jest.fn() };
    const resolver = { resolve: jest.fn().mockResolvedValue(kind === 'control'
      ? { kind, controlPhoneNumberId: 'sender-a' }
      : { kind, businessId: 'business-a', phoneNumberId: 'sender-a' }) };
    const prisma = { conversation: { upsert: jest.fn().mockResolvedValue({ id: 'conv-a' }), updateMany: jest.fn() },
      message: { create: jest.fn() } };
    const credentials = { findBusinessByWabaId: jest.fn().mockResolvedValue(null) };
    const controller = new WhatsappWebhookController(
      {} as never, prisma as never, resolver as never, queue as never,
      events as never, {} as never, { recordWebhook: jest.fn() } as never,
      {} as never, {} as never, {} as never, credentials as never,
      {} as never, {} as never, policy as never,
    );
    return { controller, queue, policy, events, prisma };
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(at);
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network call'));
  });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  it.each(['STOP', 'unsubscribe', '/stop', 'stop messaging me', "don't message me",
    'Please stop messaging me', 'Please unsubscribe me', 'Stop contacting me',
    'Do not message me again', "Please don't send me any more messages", 'No more messages please'])(
    'handles %s without enqueuing the AI', async (text) => {
      const { controller, queue, policy } = setup();
      await controller.inbound(body(text) as never);
      expect(policy.setSubscription).toHaveBeenCalledWith('sender-a', phone, false, at);
      expect(queue.enqueue).not.toHaveBeenCalled();
    },
  );

  it('does not mistake an order cancellation for a messaging opt-out', async () => {
    const { controller, queue, policy } = setup();
    await controller.inbound(body('Please stop my order') as never);
    expect(policy.setSubscription).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalled();
  });

  it('records START explicitly without interpreting it as a stock command', async () => {
    const { controller, queue, policy } = setup();
    await controller.inbound(body('START') as never);
    expect(policy.setSubscription).toHaveBeenCalledWith('sender-a', phone, true, at);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('records actual inbound time and exact sending number before queueing replies', async () => {
    const { controller, queue, policy } = setup();
    const earlier = new Date(at.getTime() - 60_000);
    await controller.inbound(body('inventory', String(earlier.getTime() / 1000)) as never);
    expect(policy.recordInbound).toHaveBeenCalledWith('sender-a', phone, earlier);
    expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ phoneNumberId: 'sender-a' }));
  });

  it('passes the unchanged signed future timestamp through advancing receipt times', async () => {
    const { controller, policy } = setup();
    const signedAt = new Date(at.getTime() + 30_000);
    for (const command of ['START', 'STOP', 'START']) {
      await controller.inbound(body(command, String(signedAt.getTime() / 1000)) as never);
      jest.advanceTimersByTime(1_000);
    }
    expect(policy.setSubscription.mock.calls.map((call) => call[3])).toEqual([signedAt, signedAt, signedAt]);
    expect(policy.recordInbound.mock.calls.map((call) => call[2])).toEqual([signedAt, signedAt, signedAt]);
  });

  it('does not restart the agent when an opted-out person sends another message', async () => {
    const { controller, queue, policy } = setup();
    policy.getState.mockResolvedValue({ optedOutAt: at });
    await controller.inbound(body('hello') as never);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(policy.setSubscription).not.toHaveBeenCalled();
  });

  it('does not open a window for an invalid timestamp', async () => {
    const { controller, queue, policy } = setup();
    await controller.inbound(body('hello', 'not-a-timestamp') as never);
    expect(policy.recordInbound).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('uses the Meta timestamp for tenant conversation activity', async () => {
    const { controller, prisma } = setup('tenant');
    const earlier = new Date(at.getTime() - 60_000);
    await controller.inbound(body('hello', String(earlier.getTime() / 1000)) as never);
    expect(prisma.conversation.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ lastCustomerMessageAt: earlier }),
    }));
  });

  it('retains whitelisted enforcement details without storing raw payload contents', async () => {
    const { controller, events } = setup();
    await controller.inbound({ object: 'whatsapp_business_account', entry: [{ id: 'waba-test',
      changes: [{ field: 'account_update', value: { event: 'ACCOUNT_VIOLATION',
        violation_info: { violation_type: 'ADULT', secret: 'must-not-be-recorded' } } }],
    }] } as never);
    const record = events.record.mock.calls.find(([, event]) => event.eventType === 'account_update:ACCOUNT_VIOLATION')?.[1];
    expect(record).toEqual(expect.objectContaining({
      details: { wabaId: 'waba-test', event: 'ACCOUNT_VIOLATION', violationType: 'ADULT' },
    }));
    expect(JSON.stringify(record)).not.toContain('must-not-be-recorded');
  });
});
