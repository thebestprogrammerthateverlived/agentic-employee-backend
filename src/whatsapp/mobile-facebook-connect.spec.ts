import { FacebookConnectController } from './facebook-connect.controller';
import { EmbeddedSignupController } from './embedded-signup.controller';
import { OnboardingService } from './onboarding.service';

const launch = 'b626ad52-e3fa-4cec-b55c-4551208dd266';
const completion = { event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING', wabaId: '11111', phoneNumberId: '22222' };

function setup() {
  let rows: any[] = [];
  const matches = (row: any, where: any): boolean => Object.entries(where ?? {}).every(([key, value]: any) => {
    if (key === 'AND') return value.every((clause: any) => matches(row, clause));
    if (value && typeof value === 'object') {
      if ('not' in value) return (row[key] ?? null) !== value.not;
      if ('path' in value) return value.path.reduce((part: any, segment: string) => part?.[segment], row[key]) === value.equals;
    }
    return (row[key] ?? null) === value;
  });
  const business: any = { id: 'business-1', whatsappPhoneNumberId: null, whatsappWabaId: null };
  const phones: any[] = [];
  const syncs: any[] = [];
  const prisma: any = {
    onboardingAttempt: {
      findFirst: jest.fn(async ({ where }: any) => [...rows].reverse().find(row => matches(row, where)) ?? null),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `consent-${rows.length + 1}`, completedAt: null, wabaId: null, phoneNumberId: null, esCompletedAt: null, steps: [], createdAt: new Date(), ...data };
        rows.push(row); return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = rows.find(row => row.id === where.id); Object.assign(row, data); return { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const found = rows.filter(row => matches(row, where)); found.forEach(row => Object.assign(row, data)); return { count: found.length };
      }),
    },
    business: { findUnique: jest.fn(async ({ where }: any) => where.id === business.id ? business : null), findFirst: jest.fn(async () => null) },
    whatsappAccount: { findUnique: jest.fn(async () => null) },
    phoneNumber: { findUnique: jest.fn(async ({ where }: any) => phones.find(phone => phone.phoneNumberId === where.phoneNumberId) ?? null) },
    coexistenceSync: { findFirst: jest.fn(async ({ where }: any) => syncs.find(row => row.businessId === where.businessId && row.phoneNumberId === where.phoneNumberId && (!where.createdAt || row.createdAt >= where.createdAt.gte)) ?? null) },
  };
  prisma.$transaction = jest.fn(async (action: any) => {
    const before = structuredClone(rows);
    try { return await action(prisma); } catch (error) { rows = before; throw error; }
  });
  const meta: any = {
    exchangeCodeForToken: jest.fn(async () => ({ accessToken: 'token-value' })),
    getSharedWhatsappAccounts: jest.fn(async () => [{ wabaId: '11111' }]),
    getEmbeddedSignupWhatsappAccounts: jest.fn(async () => [{ wabaId: '11111' }]),
    getPhoneNumbersForWaba: jest.fn(async () => [{ id: '22222' }, { id: '33333' }]),
    getPhoneNumberInfo: jest.fn(async () => ({ is_on_biz_app: true, platform_type: 'CLOUD_API' })),
    registerPhoneNumber: jest.fn(), subscribeApp: jest.fn(),
  };
  const encryption: any = { encrypt: (token: string) => `encrypted:${token}`, decrypt: () => 'token-value' };
  const leases = new Map<string, string>();
  const redis: any = {
    set: async (key: string, claim: string) => { if (leases.has(key)) return null; leases.set(key, claim); return 'OK'; },
    eval: async (_script: string, _n: number, key: string, claim: string) => { if (leases.get(key) === claim) leases.delete(key); return 1; },
  };
  const coexistence: any = { initSync: jest.fn(async (businessId: string, phoneNumberId: string, at?: Date) => { syncs.push({ id: `sync-${syncs.length + 1}`, businessId, phoneNumberId, createdAt: at ?? new Date() }); }) };
  const onboarding = new OnboardingService(prisma, encryption, meta, {} as any, redis, {} as any, {} as any, coexistence, { get: () => 0 } as any);
  const controller = new FacebookConnectController(prisma, meta, encryption, onboarding);
  const embedded = new EmbeddedSignupController(prisma, onboarding);
  const authorize = (businessId = 'business-1', clientSessionId = launch) => (controller as any).authorize(businessId, { code: 'one-use-code', clientSessionId });
  const finish = (attemptId: string, sessionData = completion, businessId = 'business-1', clientSessionId = launch) => embedded.recordStep(businessId, { attemptId, clientSessionId, sessionData } as any);
  const setActive = (attemptId: string) => {
    Object.assign(business, { whatsappPhoneNumberId: '22222', whatsappWabaId: '11111' });
    phones.push({ phoneNumberId: '22222', whatsappAccount: { businessId: 'business-1', wabaId: '11111', tokenEnc: 'encrypted:token-value' } });
    const row = rows.find(row => row.id === attemptId);
    Object.assign(row, { completedAt: new Date(), wabaId: '11111', phoneNumberId: '22222', verifiedMode: 'coexistence', exchangeSteps: { ...row.exchangeSteps, persist: { status: 'done' } } });
  };
  return { authorize, finish, controller, onboarding, meta, prisma, coexistence, business, phones, setActive, rows: () => rows };
}

describe('Mobile Facebook durable authorization', () => {
  it('saves encrypted token-only consent before discovery and never activates', async () => {
    const s = setup();
    await expect(s.authorize()).resolves.toEqual({ attemptId: 'consent-1' });
    expect(s.rows()[0]).toMatchObject({ tokenEnc: 'encrypted:token-value', wabaId: null, phoneNumberId: null, exchangeSteps: { token_exchange: { source: 'embedded_signup_v4', clientSessionId: launch } } });
    expect(s.meta.getSharedWhatsappAccounts).not.toHaveBeenCalled();
    expect(s.meta.registerPhoneNumber).not.toHaveBeenCalled();
    await expect(s.onboarding.resume('business-1')).rejects.toMatchObject({ status: 404 });
  });

  it('reuses the saved launch without exchanging the one-use code again', async () => {
    const s = setup(); await s.authorize();
    await expect(s.authorize()).resolves.toEqual({ attemptId: 'consent-1' });
    expect(s.meta.exchangeCodeForToken).toHaveBeenCalledTimes(1);
    await expect(s.controller.status('business-1')).resolves.toEqual({ hasIncomplete: true, attemptId: 'consent-1', clientSessionId: launch });
  });

  it('serializes concurrent deliveries and recovers the saved result on retry', async () => {
    const s = setup();
    const result = await Promise.allSettled([s.authorize(), s.authorize()]);
    expect(result.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(result.find(item => item.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    await expect(s.authorize()).resolves.toEqual({ attemptId: 'consent-1' });
    expect(s.meta.exchangeCodeForToken).toHaveBeenCalledTimes(1);
  });

  it('isolates identical launch IDs across tenants', async () => {
    const s = setup(); await s.authorize();
    await expect(s.authorize('business-2')).resolves.toEqual({ attemptId: 'consent-2' });
    expect(s.meta.exchangeCodeForToken).toHaveBeenCalledTimes(2);
    expect(s.rows()[0].completedAt).toBeNull();
  });

  it('rejects stale launch retries without superseding the latest consent', async () => {
    const s = setup(); await s.authorize(); await s.authorize('business-1', '61197285-9ff0-4359-b8e6-59de80c98400');
    await expect(s.authorize()).rejects.toMatchObject({ status: 409 });
    expect(s.meta.exchangeCodeForToken).toHaveBeenCalledTimes(2);
    expect((await s.controller.status('business-1')).attemptId).toBe('consent-2');
  });

  it('rolls back consent creation and supersession together on persistence failure', async () => {
    const s = setup(); await s.authorize();
    s.prisma.onboardingAttempt.updateMany.mockRejectedValueOnce(new Error('write failed'));
    await expect(s.authorize('business-1', '61197285-9ff0-4359-b8e6-59de80c98400')).rejects.toThrow('write failed');
    expect(s.rows()).toHaveLength(1); expect(s.rows()[0].completedAt).toBeNull();
    await expect(s.authorize()).resolves.toEqual({ attemptId: 'consent-1' });
  });

  it('keeps authorization recoverable when later asset discovery fails', async () => {
    const s = setup(); await s.authorize();
    s.meta.getEmbeddedSignupWhatsappAccounts.mockRejectedValueOnce(new Error('discovery failed'));
    await expect(s.controller.assets('business-1', 'consent-1')).rejects.toThrow('discovery failed');
    await expect(s.controller.status('business-1')).resolves.toMatchObject({ attemptId: 'consent-1', clientSessionId: launch });
  });
});

describe('Attempt-bound Embedded Signup completion', () => {
  it('saves exact completion with server time while leaving the picker selection empty', async () => {
    const s = setup(); await s.authorize(); await s.finish('consent-1');
    expect(s.rows()[0]).toMatchObject({ wabaId: null, phoneNumberId: null, esCompletedAt: expect.any(Date), exchangeSteps: { embedded_signup_completion: { ...completion, at: expect.any(String) } } });
    expect(s.coexistence.initSync).not.toHaveBeenCalled();
  });

  it('supports completion without a phone and never guesses the first accessible number', async () => {
    const s = setup(); await s.authorize();
    await s.finish('consent-1', { event: 'FINISH_ONLY_WABA', wabaId: '11111' } as any);
    expect(s.rows()[0].exchangeSteps.embedded_signup_completion.phoneNumberId).toBeUndefined();
    expect(s.meta.getPhoneNumbersForWaba).not.toHaveBeenCalled();
    expect(s.coexistence.initSync).not.toHaveBeenCalled();
  });

  it.each(['tenant', 'session', 'source', 'stale', 'waba', 'phone'])('rejects completion with wrong %s binding', async kind => {
    const s = setup(); await s.authorize();
    if (kind === 'source') delete s.rows()[0].exchangeSteps.token_exchange.source;
    if (kind === 'stale') await s.authorize('business-1', '61197285-9ff0-4359-b8e6-59de80c98400');
    await expect(s.finish('consent-1', { ...completion, ...(kind === 'waba' ? { wabaId: '99999' } : {}), ...(kind === 'phone' ? { phoneNumberId: '99999' } : {}) }, kind === 'tenant' ? 'business-2' : 'business-1', kind === 'session' ? '61197285-9ff0-4359-b8e6-59de80c98400' : launch)).rejects.toBeDefined();
    expect(s.rows()[0].exchangeSteps.embedded_signup_completion).toBeUndefined();
  });

  it('preserves original completion time on replay and rejects conflicting completion', async () => {
    const s = setup(); await s.authorize(); await s.finish('consent-1');
    const at = s.rows()[0].esCompletedAt;
    await s.finish('consent-1'); expect(s.rows()[0].esCompletedAt).toEqual(at);
    await expect(s.finish('consent-1', { ...completion, phoneNumberId: '33333' })).rejects.toMatchObject({ status: 409 });
  });

  it('attaches late completion to activated consent and syncs the exact live phone only once', async () => {
    const s = setup(); await s.authorize(); s.setActive('consent-1');
    await s.finish('consent-1'); await s.finish('consent-1');
    expect(s.coexistence.initSync).toHaveBeenCalledTimes(1);
    expect(s.coexistence.initSync).toHaveBeenCalledWith('business-1', '22222', s.rows()[0].esCompletedAt);
  });

  it.each(['different-phone', 'not-live-coexistence', 'expired'])('does not sync %s completion', async kind => {
    const s = setup(); await s.authorize(); s.setActive('consent-1');
    if (kind === 'different-phone') s.business.whatsappPhoneNumberId = '33333';
    if (kind === 'not-live-coexistence') s.meta.getPhoneNumberInfo.mockResolvedValue({ is_on_biz_app: false, platform_type: 'CLOUD_API' });
    await s.finish('consent-1');
    if (kind === 'expired') {
      s.coexistence.initSync.mockClear();
      const expired = new Date(Date.now() - 25 * 60 * 60 * 1000);
      s.rows()[0].esCompletedAt = expired;
      s.rows()[0].exchangeSteps.embedded_signup_completion.at = expired.toISOString();
      await s.finish('consent-1');
    }
    expect(s.coexistence.initSync).not.toHaveBeenCalled();
  });

  it('does not start history for an existing coexistence phone after ordinary signup', async () => {
    const s = setup(); await s.authorize(); s.setActive('consent-1');
    await s.finish('consent-1', { ...completion, event: 'FINISH' });
    expect(s.coexistence.initSync).not.toHaveBeenCalled();
  });
});
