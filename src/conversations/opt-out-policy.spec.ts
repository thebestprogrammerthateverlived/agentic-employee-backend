import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';

describe('merchant records an off-platform WhatsApp opt-out', () => {
  function setup(businessId = 'merchant-a', channel = 'WHATSAPP', senderBusinessId = businessId) {
    const prisma = { conversation: { findUnique: jest.fn().mockResolvedValue({
      id: 'c', businessId, channel, customerPhone: '+2348000000001', phoneNumberId: 'sender-a',
    }) }, message: { findMany: jest.fn().mockResolvedValue([]) } };
    const policy = { setSubscription: jest.fn() };
    const controller = new ConversationsController(new ConversationsService(prisma as never),
      {} as never, policy as never, { resolveByPhoneNumberId: jest.fn().mockResolvedValue({ businessId: senderBusinessId }) } as never);
    return { controller, policy };
  }
  it('suppresses only the conversation sender and recipient without sending a message', async () => {
    const { controller, policy } = setup();
    const result = await controller.whatsappOptOut({ businessId: 'merchant-a' } as never, 'c');
    expect(result).toEqual({ ok: true });
    expect(policy.setSubscription).toHaveBeenCalledWith('sender-a', '+2348000000001', false, expect.any(Date));
  });
  it('does not allow another merchant to change the recipient preference', async () => {
    const { controller, policy } = setup('merchant-b');
    await expect(controller.whatsappOptOut({ businessId: 'merchant-a' } as never, 'c')).rejects.toThrow('Conversation not found');
    expect(policy.setSubscription).not.toHaveBeenCalled();
  });
  it('does not turn a web visitor into a WhatsApp recipient', async () => {
    const { controller, policy } = setup('merchant-a', 'WEB');
    await expect(controller.whatsappOptOut({ businessId: 'merchant-a' } as never, 'c')).rejects.toThrow('WhatsApp');
    expect(policy.setSubscription).not.toHaveBeenCalled();
  });
  it('does not change preferences after the old conversation number moves to another merchant', async () => {
    const { controller, policy } = setup('merchant-a', 'WHATSAPP', 'merchant-b');
    await expect(controller.whatsappOptOut({ businessId: 'merchant-a' } as never, 'c')).rejects.toThrow('WhatsApp sender');
    expect(policy.setSubscription).not.toHaveBeenCalled();
  });
});
