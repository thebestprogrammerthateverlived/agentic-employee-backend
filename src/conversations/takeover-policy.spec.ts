import { TakeoverService } from './takeover.service';

describe('manual WhatsApp reply identity', () => {
  it('uses the conversation sender rather than the business primary', async () => {
    const prisma = {
      conversation: { findUnique: jest.fn().mockResolvedValue({ id: 'c', businessId: 'b',
        channel: 'WHATSAPP', customerPhone: '+2348000000001', phoneNumberId: 'sender-two' }) },
      message: { create: jest.fn() },
    };
    const sender = {
      getTenantContext: jest.fn().mockResolvedValue({ phoneNumberId: 'primary', token: 'fake' }),
      getTenantContextForNumber: jest.fn().mockResolvedValue({ phoneNumberId: 'sender-two', token: 'fake' }),
      sendMessageRateLimited: jest.fn().mockResolvedValue({ messageId: 'fake-sent' }),
    };
    const service = new TakeoverService(prisma as never, {} as never, {} as never,
      {} as never, sender as never, {} as never);
    await service.ownerManualReply('c', 'Your order is ready', 'b');
    expect(sender.sendMessageRateLimited).toHaveBeenCalledWith('sender-two', '+2348000000001',
      { type: 'text', body: 'Your order is ready' }, expect.objectContaining({
        ctx: { phoneNumberId: 'sender-two', token: 'fake' }, businessId: 'b',
      }));
    expect(sender.getTenantContext).not.toHaveBeenCalled();
  });
});
