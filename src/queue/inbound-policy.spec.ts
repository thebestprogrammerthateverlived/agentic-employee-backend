import { InboundMessageWorker } from './inbound-message.worker';

describe('delayed inbound jobs', () => {
  it('does not reopen an expired window or invoke the agent for an old queued message', async () => {
    const window = { markOpen: jest.fn(), isOpen: jest.fn().mockResolvedValue(false) };
    const sender = {
      getTenantContextForNumber: jest.fn().mockResolvedValue({ phoneNumberId: 'sender-a', token: 'fake' }),
      sendMessageRateLimited: jest.fn().mockResolvedValue({ messageId: 'fake' }),
    };
    const orchestrator = { processMessage: jest.fn().mockResolvedValue({ responseText: '', richMessages: [] }) };
    const worker = new InboundMessageWorker({} as never, {} as never, {} as never, {} as never,
      sender as never, orchestrator as never, {} as never, {} as never, window as never,
      { getState: jest.fn().mockResolvedValue(null) } as never);
    await (worker as unknown as { processTenantMessage(data: unknown): Promise<void> }).processTenantMessage({
      businessId: 'b', customerPhone: '+2348000000001', conversationId: 'c',
      phoneNumberId: 'sender-a', messageId: 'm', messageType: 'location',
    });
    expect(window.markOpen).not.toHaveBeenCalled();
    expect(orchestrator.processMessage).not.toHaveBeenCalled();
  });
});
