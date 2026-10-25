import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../common/config/env.config';

import { RefundsService } from './refunds.service';
import { WhatsappRecipientPolicyService } from '../whatsapp/whatsapp-recipient-policy.service';
import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';

describe('Refund rejection original sender and explicit permission', () => {
  const now = new Date('2026-10-21T12:00:00.000Z');
  const customerPhone = '+2348012345678';
  let conversation: Record<string, unknown> | null;
  let optedInAt: Date | null;
  let optedOutAt: Date | null;
  let orderConversationId: string | null;
  let prisma: any;
  let credentials: { getCredentialsForBusiness: jest.Mock; getCredentialsForPhoneNumber: jest.Mock; resolveByPhoneNumberId: jest.Mock };
  let fetchMock: jest.SpyInstance;
  let service: RefundsService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
    optedInAt = now;
    optedOutAt = null;
    orderConversationId = 'conversation-a';
    conversation = {
      id: 'conversation-a', businessId: 'business-a', customerPhone, channel: 'WHATSAPP',
      phoneNumberId: 'secondary-sender',
    };
    prisma = {
      refundRequest: {
        findUnique: jest.fn(async () => ({
          id: 'refund-a', businessId: 'business-a', status: 'AWAITING_OWNER',
          order: { customerPhone, conversationId: orderConversationId },
        })),
        update: jest.fn(),
      },
      conversation: { findFirst: jest.fn(async ({ where }: any) => conversation && Object.entries(where)
        .every(([field, value]) => conversation?.[field] === value) ? conversation : null) },
      whatsappRecipientState: { findUnique: jest.fn(async () => ({ lastInboundAt: now, optedInAt, optedOutAt })) },
    };
    credentials = {
      getCredentialsForBusiness: jest.fn().mockResolvedValue({ phoneNumberId: 'primary-sender', token: 'test-token' }),
      getCredentialsForPhoneNumber: jest.fn(async (phoneNumberId: string) => ({ phoneNumberId, token: 'test-token' })),
      resolveByPhoneNumberId: jest.fn().mockResolvedValue({ businessId: 'business-a', phoneNumberId: 'secondary-sender' }),
    };
    const config = new ConfigService<EnvConfig, true>({ WHATSAPP_RATE_LIMIT_ENABLED: false, META_API_VERSION: 'test' });
    const sender = new WhatsappSenderService(config, {} as any, credentials as any, undefined,
      new WhatsappRecipientPolicyService(prisma));
    service = new RefundsService(prisma, {} as any, sender, config, {} as any, {} as any, {} as any);
    fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external fetch'));
  });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });
  const reject = () => service.reject('refund-a', 'business-a', 'owner-a', 'Refund not approved');

  it('notifies from the order conversation sender instead of the business primary number', async () => {
    fetchMock.mockResolvedValue(new Response('{"messages":[{"id":"refund-notice"}]}'));
    await reject();
    expect(credentials.getCredentialsForPhoneNumber).toHaveBeenCalledWith('secondary-sender', 'business-a');
    expect(credentials.getCredentialsForBusiness).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/secondary-sender/messages'), expect.anything());
    expect(prisma.refundRequest.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: { order: { select: { customerPhone: true, conversationId: true } } },
    }));
    expect(prisma.conversation.findFirst).toHaveBeenCalledWith({
      where: { id: 'conversation-a', businessId: 'business-a', customerPhone, channel: 'WHATSAPP' },
      select: { phoneNumberId: true },
    });
  });

  it('requires proactive opt-in even while the customer-service window is open', async () => {
    optedInAt = null;
    await expect(reject()).resolves.toBeUndefined();
    expect(prisma.refundRequest.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED' }) }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves the rejection when durable STOP prevents customer notification', async () => {
    optedOutAt = now;
    await expect(reject()).resolves.toBeUndefined();
    expect(prisma.refundRequest.update).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { phoneNumberId: null },
    { businessId: 'another-business' },
    { customerPhone: '+2348099999999' },
    { channel: 'WEB' },
  ])('does not substitute a primary sender for absent or mismatched identity: %s', async (override) => {
    conversation = override === null ? null : { ...conversation, ...override };
    await expect(reject()).resolves.toBeUndefined();
    expect(prisma.refundRequest.update).toHaveBeenCalled();
    expect(credentials.getCredentialsForBusiness).not.toHaveBeenCalled();
    expect(credentials.getCredentialsForPhoneNumber).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips notification for legacy orders with no conversation identity', async () => {
    orderConversationId = null;
    await expect(reject()).resolves.toBeUndefined();
    expect(credentials.getCredentialsForBusiness).not.toHaveBeenCalled();
    expect(credentials.getCredentialsForPhoneNumber).not.toHaveBeenCalled();
    expect(prisma.conversation.findFirst).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
