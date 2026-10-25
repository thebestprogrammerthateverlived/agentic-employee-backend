import { ConversationWindowService } from './conversation-window.service';

describe('ConversationWindowService durable sender-scoped window', () => {
  const now = new Date('2026-10-21T12:00:00.000Z');
  let policy: { recordInbound: jest.Mock; getState: jest.Mock };
  let service: ConversationWindowService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
    policy = { recordInbound: jest.fn(), getState: jest.fn().mockResolvedValue(null) };
    service = new ConversationWindowService(policy as any);
  });
  afterEach(() => jest.useRealTimers());

  it('records actual event time against the sending number', async () => {
    const actual = new Date(now.getTime() - 60_000);
    await service.markOpen('sender-a', '+2348012345678', actual);
    expect(policy.recordInbound).toHaveBeenCalledWith('sender-a', '+2348012345678', actual);
  });

  it('defaults to receipt time only when explicitly called without event time', async () => {
    await service.markOpen('sender-a', '+2348012345678');
    expect(policy.recordInbound).toHaveBeenCalledWith('sender-a', '+2348012345678', now);
  });

  it.each([null, new Date(now.getTime() - 86_400_000), new Date(now.getTime() + 1)])(
    'closes missing, expired, and invalid future windows: %s', async (lastInboundAt) => {
      policy.getState.mockResolvedValue(lastInboundAt ? { lastInboundAt } : null);
      await expect(service.isOpen('sender-a', '+2348012345678')).resolves.toBe(false);
      expect(policy.getState).toHaveBeenCalledWith('sender-a', '+2348012345678');
    },
  );

  it('opens only a recent durable timestamp, regardless of old Redis markers', async () => {
    policy.getState.mockResolvedValue({ lastInboundAt: new Date(now.getTime() - 1) });
    await expect(service.isOpen('sender-a', '+2348012345678')).resolves.toBe(true);
  });
});
