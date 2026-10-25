import { OutboundNotificationService } from './outbound-notification.service';

describe('transactional message window identity', () => {
  it.each(['PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'MISSING', 'WRONG_LANGUAGE', 'APPROVED', 'UNAVAILABLE'])('requires matching configured approved template: %s', async (status) => {
    const ctx = { phoneNumberId: 'sender-two', token: 'fake' };
    const sender = { getTenantContextForNumber: jest.fn().mockResolvedValue(ctx), sendMessageRateLimited: jest.fn().mockResolvedValue({ messageId: 'sent' }) };
    const prisma = {
      conversation: { findFirst: jest.fn().mockResolvedValue({ phoneNumberId: ctx.phoneNumberId }) },
      business: { findUnique: jest.fn().mockResolvedValue({ outsideWindowTemplatesEnabled: true, eventTemplates: { ORDER_PAID: { templateName: 'configured_payment', language: 'en_US' } } }) },
    };
    const templates = { listTemplates: jest.fn().mockResolvedValue({ data: status === 'MISSING' ? [] : [{ name: 'configured_payment', language: status === 'WRONG_LANGUAGE' ? 'es' : 'en_US', status: status === 'WRONG_LANGUAGE' ? 'APPROVED' : status }] }) };
    if (status === 'UNAVAILABLE') templates.listTemplates.mockRejectedValue(new Error('template store unavailable'));
    const service = new OutboundNotificationService(sender as never, prisma as never, { isOpen: async () => false } as never,
      { resolveByPhoneNumberId: async () => ({ businessId: 'b' }) } as never, templates as never);
    const result = service.sendCustomerTransactional({ businessId: 'b', conversationId: 'conv', customerPhone: '+2348000000001', event: 'ORDER_PAID', freeFormText: 'Paid' });
    if (status === 'UNAVAILABLE') await expect(result).rejects.toThrow('template store unavailable');
    else await expect(result).resolves.toEqual(status === 'APPROVED'
      ? { sent: 'template', messageId: 'sent' } : { sent: 'skipped', reason: 'no_template' });
    expect(sender.sendMessageRateLimited).toHaveBeenCalledTimes(status === 'APPROVED' ? 1 : 0);
    if (status === 'APPROVED') expect(sender.sendMessageRateLimited).toHaveBeenCalledWith(ctx.phoneNumberId,
      '+2348000000001', expect.objectContaining({ type: 'template', templateName: 'configured_payment', language: 'en_US' }),
      expect.objectContaining({ businessId: 'b', purpose: 'proactive' }));
  });
  it('uses the originating conversation number for its window and send', async () => {
    const ctx = { phoneNumberId: 'sender-two', token: 'fake' };
    const sender = {
      getTenantContext: jest.fn().mockResolvedValue({ phoneNumberId: 'primary', token: 'fake' }),
      getTenantContextForNumber: jest.fn().mockResolvedValue(ctx),
      sendMessageRateLimited: jest.fn().mockResolvedValue({ messageId: 'fake-message' }),
    };
    const prisma = { conversation: { findFirst: jest.fn().mockResolvedValue({ phoneNumberId: 'sender-two' }) } };
    const window = { isOpen: jest.fn().mockResolvedValue(true) };
    const service = new OutboundNotificationService(sender as never, prisma as never, window as never, {} as never, {} as never);
    await service.sendCustomerTransactional({ businessId: 'b', conversationId: 'conv',
      customerPhone: '+2348000000001', event: 'ORDER_PAID', freeFormText: 'Payment received' });
    expect(prisma.conversation.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'conv', businessId: 'b', customerPhone: '+2348000000001', channel: 'WHATSAPP' },
    }));
    expect(window.isOpen).toHaveBeenCalledWith('sender-two', '+2348000000001');
    expect(sender.sendMessageRateLimited).toHaveBeenCalledWith('sender-two', '+2348000000001',
      { type: 'text', body: 'Payment received' }, expect.objectContaining({ ctx, purpose: 'proactive' }));
  });
});
