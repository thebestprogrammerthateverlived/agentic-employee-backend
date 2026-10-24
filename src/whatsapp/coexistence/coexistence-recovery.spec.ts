import { CoexistenceService } from './coexistence.service';

describe('Recovered coexistence signup deadlines', () => {
  const hour = 60 * 60 * 1000;
  beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(new Date('2026-10-24T12:00:00Z')); });
  afterEach(() => jest.useRealTimers());

  function setup() {
    const sync = { id: 'sync-1', createdAt: new Date(Date.now() - 25 * hour), completedAt: null, failedAt: null };
    const prisma: any = { coexistenceSync: {
      create: jest.fn(async () => sync),
      findUnique: jest.fn(async () => sync),
      update: jest.fn(async () => sync),
    } };
    const queue: any = { enqueue: jest.fn(async () => undefined), enqueueDelayed: jest.fn(async () => undefined) };
    const credentials: any = { getCredentialsForBusiness: jest.fn() };
    const service = new CoexistenceService(prisma, {} as any, {} as any, credentials, queue);
    return { service, prisma, queue, credentials };
  }

  it('retains the original signup time and remaining deadline after delayed phone selection', async () => {
    const s = setup();
    const completedAt = new Date(Date.now() - 2 * hour);
    await s.service.initSync('business-1', '22222', completedAt);
    expect(s.prisma.coexistenceSync.create).toHaveBeenCalledWith({ data: { businessId: 'business-1', phoneNumberId: '22222', createdAt: completedAt } });
    expect(s.queue.enqueueDelayed.mock.calls.map((call: unknown[]) => call[1])).toEqual([0, 22 * hour]);
  });

  it('does not enqueue expired recovered onboarding', async () => {
    const s = setup();
    await s.service.initSync('business-1', '22222', new Date(Date.now() - 25 * hour));
    expect(s.prisma.coexistenceSync.create).not.toHaveBeenCalled();
    expect(s.queue.enqueue).not.toHaveBeenCalled();
  });

  it('does not send history requests when the queued job starts after its deadline', async () => {
    const s = setup();
    await s.service.fireSync('sync-1');
    expect(s.credentials.getCredentialsForBusiness).not.toHaveBeenCalled();
    expect(s.prisma.coexistenceSync.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ failedAt: expect.any(Date) }) }));
  });
});
