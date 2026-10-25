import { ConfigService } from '@nestjs/config';

import { CheckoutService, type OrderCheckoutInput } from './checkout.service';
import { WhatsappRecipientPolicyService } from '../whatsapp/whatsapp-recipient-policy.service';
import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';

describe('Native cart checkout original WhatsApp sender', () => {
  const now = new Date('2026-10-21T12:00:00.000Z');
  const customerPhone = '+2348012345678';
  const input: OrderCheckoutInput = {
    businessId: 'business-a', customerPhone, conversationId: 'conversation-a',
    order: {
      catalogId: 'catalog-a',
      items: [{ productRetailerId: 'sku-a', quantity: 2, itemPrice: 500, currency: 'NGN' }],
    },
  };
  let conversation: Record<string, unknown> | null;
  let prisma: any;
  let redis: { set: jest.Mock };
  let credentials: { getCredentialsForBusiness: jest.Mock; getCredentialsForPhoneNumber: jest.Mock; resolveByPhoneNumberId: jest.Mock };
  let fetchMock: jest.SpyInstance;
  let service: CheckoutService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
    conversation = {
      id: 'conversation-a', businessId: 'business-a', customerPhone, channel: 'WHATSAPP',
      phoneNumberId: 'secondary-sender', customerName: 'Customer A',
    };
    prisma = {
      business: { findUnique: jest.fn().mockResolvedValue({ isLive: true, businessType: 'SERVICES', country: 'NG' }) },
      conversation: {
        findUnique: jest.fn(async () => conversation),
        findFirst: jest.fn(async ({ where }: any) => conversation && Object.entries(where)
          .every(([field, value]) => conversation?.[field] === value) ? conversation : null),
      },
      message: { create: jest.fn() },
      whatsappRecipientState: { findUnique: jest.fn(async () => ({ lastInboundAt: now, optedOutAt: null, optedInAt: null })) },
    };
    redis = { set: jest.fn() };
    credentials = {
      getCredentialsForBusiness: jest.fn().mockResolvedValue({ phoneNumberId: 'primary-sender', token: 'test-token' }),
      getCredentialsForPhoneNumber: jest.fn(async (phoneNumberId: string) => ({ phoneNumberId, token: 'test-token' })),
      resolveByPhoneNumberId: jest.fn().mockResolvedValue({ businessId: 'business-a', phoneNumberId: 'secondary-sender' }),
    };
    const policy = new WhatsappRecipientPolicyService(prisma);
    const sender = new WhatsappSenderService(
      new ConfigService({ WHATSAPP_RATE_LIMIT_ENABLED: false, META_API_VERSION: 'test' }),
      {} as any, credentials as any, undefined, policy,
    );
    service = new CheckoutService(prisma, redis as any, {
      reconcile: jest.fn().mockResolvedValue(undefined),
      resolveOrderItems: jest.fn().mockResolvedValue({
        resolved: [{ product: { id: 'product-a', name: 'Appointment', price: 500, imageUrl: null }, quantity: 2 }],
        unmatched: [],
      }),
    } as any, sender);
    fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external fetch'));
  });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  it('replies from the original secondary number and reuses scoped customer details', async () => {
    fetchMock.mockResolvedValue(new Response('{"messages":[{"id":"test-reply"}]}'));
    await service.handleOrder(input);
    expect(credentials.getCredentialsForPhoneNumber).toHaveBeenCalledWith('secondary-sender', 'business-a');
    expect(credentials.getCredentialsForBusiness).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/secondary-sender/messages'), expect.anything());
    expect(prisma.conversation.findFirst).toHaveBeenCalledWith({
      where: { id: 'conversation-a', businessId: 'business-a', customerPhone, channel: 'WHATSAPP' },
      select: { phoneNumberId: true, customerName: true },
    });
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
    expect(JSON.parse(redis.set.mock.calls[0][1])).toMatchObject({ customerName: 'Customer A', subtotal: 1000 });
  });

  it.each([
    null,
    { phoneNumberId: null },
    { businessId: 'another-business' },
    { customerPhone: '+2348099999999' },
    { channel: 'WEB' },
  ])('does not guess a sender for missing or mismatched conversation identity: %s', async (override) => {
    conversation = override === null ? null : { ...conversation, ...override };
    await expect(service.handleOrder(input)).resolves.toBeUndefined();
    expect(credentials.getCredentialsForBusiness).not.toHaveBeenCalled();
    expect(credentials.getCredentialsForPhoneNumber).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
