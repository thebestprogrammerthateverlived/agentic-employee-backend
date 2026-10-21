import { FacebookConnectController } from './facebook-connect.controller';
import { OnboardingService } from './onboarding.service';

function setup(options: { registered?: boolean; businessApp?: boolean; cloud?: boolean; owner?: string; failPhoneWrite?: boolean; superseded?: boolean; missingPhone?: boolean } = {}) {
  let state: any = {
    business: { id: 'business-1', whatsappPhoneNumberId: 'old-phone', whatsappMetaPinHash: 'known-pin', isLive: true, onboardingStatus: 'LIVE', setupFeePaidAt: null },
    accounts: [{ id: 'account-old', businessId: 'business-1', wabaId: 'old-waba', tokenEnc: 'old-token' }],
    phones: [{ id: 'old', phoneNumberId: 'old-phone', whatsappAccountId: 'account-old', isPrimary: true }],
  };
  const attempt: any = {
    id: 'activation-1', businessId: 'business-1', esVersion: 'flb_activation', tokenEnc: 'new-token',
    wabaId: 'new-waba', phoneNumberId: 'new-phone', requestedMode: 'full_migration',
    verifiedMode: null, platformType: null, isOnBizApp: null, pinHash: null,
    steps: [{ event: 'FACEBOOK_AUTHORIZATION', attemptId: 'consent-1' }],
    completedAt: null, esCompletedAt: new Date(), exchangeSteps: { token_exchange: { status: 'done' } },
  };
  const consent: any = { id: 'consent-1', businessId: 'business-1', esVersion: 'flb', tokenEnc: options.superseded ? 'newer-token' : 'new-token', completedAt: new Date(), exchangeSteps: {} };
  const attempts = [consent, attempt];
  const prisma: any = {
    onboardingAttempt: {
      findFirst: jest.fn(async ({ where }: any) => [...attempts].reverse().find(a => Object.entries(where).every(([key, value]: any) => value && typeof value === 'object' && 'not' in value ? (a[key] ?? null) !== value.not : a[key] === value)) ?? null),
      create: jest.fn(async ({ data }: any) => { const row = { ...data, id: `activation-${attempts.length}`, completedAt: null }; attempts.push(row); return { ...row }; }),
      update: jest.fn(async ({ where, data }: any) => { const row = attempts.find(a => a.id === where.id); Object.assign(row, data); return { ...row }; }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = attempts.filter(a => Object.entries(where).every(([key, value]: any) => value && typeof value === 'object' && 'not' in value ? (a[key] ?? null) !== value.not : a[key] === value));
        rows.forEach(row => Object.assign(row, data)); return { count: rows.length };
      }),
    },
    business: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async ({ where }: any) => where.id || where.whatsappPhoneNumberId === state.business.whatsappPhoneNumberId ? state.business : null),
      findUniqueOrThrow: jest.fn(async () => state.business),
      update: jest.fn(async ({ data }: any) => { Object.assign(state.business, data); return state.business; }),
    },
    whatsappAccount: {
      findUnique: jest.fn(async ({ where }: any) => options.owner ? { id: 'someone-else', businessId: options.owner } : state.accounts.find((a: any) => a.wabaId === where.wabaId) ?? null),
      upsert: jest.fn(async ({ create, update, where }: any) => {
        let account = state.accounts.find((a: any) => a.wabaId === where.wabaId);
        if (account) Object.assign(account, update); else { account = { id: 'account-new', ...create }; state.accounts.push(account); }
        return account;
      }),
    },
    phoneNumber: {
      findUnique: jest.fn(async ({ where }: any) => {
        const phone = state.phones.find((p: any) => p.phoneNumberId === where.phoneNumberId);
        return phone ? { ...phone, whatsappAccount: state.accounts.find((a: any) => a.id === phone.whatsappAccountId) } : null;
      }),
      updateMany: jest.fn(async ({ data }: any) => { state.phones.forEach((p: any) => Object.assign(p, data)); return { count: state.phones.length }; }),
      upsert: jest.fn(async ({ create, update, where }: any) => {
        if (options.failPhoneWrite) throw new Error('phone write unavailable');
        let phone = state.phones.find((p: any) => p.phoneNumberId === where.phoneNumberId);
        if (phone) Object.assign(phone, update); else { phone = { id: 'new', ...create }; state.phones.push(phone); }
        return phone;
      }),
    },
    coexistenceSync: { findFirst: jest.fn(async () => ({ id: 'existing-sync' })) },
  };
  prisma.$transaction = jest.fn(async (action: any) => {
    const before = structuredClone(state);
    try { return await action(prisma); } catch (error) { state = before; throw error; }
  });
  const meta: any = {
    getSharedWhatsappAccounts: jest.fn(async () => [{ wabaId: 'new-waba' }]),
    exchangeCodeForToken: jest.fn(async () => ({ accessToken: 'special-token' })),
    getPhoneNumbersForWaba: jest.fn(async () => options.missingPhone ? [] : [{ id: attempt.phoneNumberId }]),
    getPhoneNumberInfo: jest.fn(async () => ({
      display_phone_number: '+2348012345678', verified_name: 'Shop', quality_rating: 'GREEN',
      status: options.registered ? 'CONNECTED' : 'PENDING',
      platform_type: options.cloud === false ? 'NOT_APPLICABLE' : 'CLOUD_API',
      is_on_biz_app: options.businessApp ?? false,
    })),
    subscribeApp: jest.fn(async () => ({ success: true })),
    registerPhoneNumber: jest.fn(async () => undefined),
  };
  const locks = new Map<string, string>();
  const redis: any = {
    sadd: async () => 1,
    set: async (key: string, claim: string) => { if (locks.has(key)) return null; locks.set(key, claim); return 'OK'; },
    eval: async (_script: string, _keys: number, key: string, claim: string) => { if (locks.get(key) === claim) { locks.delete(key); return 1; } return 0; },
  };
  const service = new OnboardingService(prisma, { decrypt: () => 'token', encrypt: () => 'special-token' } as any, meta,
    { hashPin: () => 'new-pin', invalidateCache: async () => undefined } as any,
    redis, {} as any,
    { transition: async () => undefined } as any,
    { initSync: async () => undefined } as any, { get: () => 0 } as any);
  return { service, attempt, consent, prisma, meta, redis, getState: () => state };
}

describe('Facebook Connect activation persistence', () => {
  it('retires a previously successful Facebook consent when Embedded Signup saves a newer authorization', async () => {
    const { service, attempt, consent, prisma, meta } = setup();
    const completedAt = consent.completedAt;
    const snapshot = { ...attempt };
    await service.exchange('business-1', { code: 'new-code', wabaId: 'special-waba', phoneNumberId: 'special-phone' });
    const controller = new FacebookConnectController(prisma, meta, { decrypt: () => 'token' } as any, service);
    for (const method of ['assets', 'addPhoneNumber', 'requestCode', 'verifyCode', 'activate']) {
      const args = method === 'assets' ? consent.id : { attemptId: consent.id, wabaId: 'new-waba', phoneNumberId: 'new-phone', codeMethod: 'SMS', code: '123456' };
      await expect((controller as any)[method]('business-1', args)).rejects.toMatchObject({ status: 409 });
    }
    await expect(service.runRemainingSteps(snapshot, true)).rejects.toMatchObject({ status: 409 });
    expect(consent.completedAt).toBe(completedAt);
  });

  it('rejects a retired original consent on generic resume before writing any steps', async () => {
    const { service, consent, prisma } = setup();
    consent.lastError = 'Superseded by a newer Embedded Signup authorization.';
    await expect(service.resume('business-1')).rejects.toMatchObject({ status: 409 });
    expect(prisma.onboardingAttempt.update).not.toHaveBeenCalled();
  });

  it('does not authorize an old activation with a newer same-token Facebook consent', async () => {
    const { service, attempt, consent, prisma } = setup();
    consent.id = 'new-consent-same-token';
    await expect(service.runRemainingSteps(attempt, true)).rejects.toMatchObject({ status: 409 });
    expect(prisma.onboardingAttempt.update).not.toHaveBeenCalled();
  });

  it('rejects a stale selection snapshot before writing steps', async () => {
    const { service, attempt, prisma } = setup();
    const stale = { ...attempt };
    attempt.phoneNumberId = 'switched-phone';
    await expect(service.runRemainingSteps(stale, true)).rejects.toMatchObject({ status: 409 });
    expect(prisma.onboardingAttempt.update).not.toHaveBeenCalled();
  });

  it('serializes generic resume, modal switching, and Embedded Signup on the same business lease', async () => {
    const { service, attempt, consent, prisma, meta, redis, getState } = setup();
    let entered!: () => void;
    let release!: () => void;
    const subscribed = new Promise<void>(resolve => { entered = resolve; });
    const unblock = new Promise<void>(resolve => { release = resolve; });
    meta.subscribeApp.mockImplementationOnce(async () => { entered(); await unblock; return { success: true }; });
    const controller = new FacebookConnectController(prisma, {
      ...meta, getSharedWhatsappAccounts: async () => [{ wabaId: 'new-waba' }],
      getPhoneNumbersForWaba: async () => [{ id: 'new-phone' }, { id: 'switched-phone' }],
    } as any, { decrypt: () => 'token' } as any, service);
    const resuming = service.resume('business-1');
    await subscribed;
    try {
      await expect(controller.activate('business-1', { attemptId: consent.id, wabaId: 'new-waba', phoneNumberId: 'switched-phone' })).rejects.toMatchObject({ status: 409 });
      await expect(service.exchange('business-1', { code: 'code', wabaId: 'new-waba', phoneNumberId: 'switched-phone' })).rejects.toMatchObject({ status: 409 });
      expect(attempt.phoneNumberId).toBe('new-phone');
    } finally { release(); await resuming; }
    expect(getState().business.whatsappPhoneNumberId).toBe('new-phone');
    meta.getPhoneNumbersForWaba.mockResolvedValue([{ id: 'new-phone' }, { id: 'switched-phone' }]);
    await controller.activate('business-1', { attemptId: consent.id, wabaId: 'new-waba', phoneNumberId: 'switched-phone' });
    expect(getState().business.whatsappPhoneNumberId).toBe('switched-phone');
    expect(getState().phones.filter((p: any) => p.isPrimary).map((p: any) => p.phoneNumberId)).toEqual(['switched-phone']);
  });

  it('rejects superseded Facebook activation when resumed through the generic onboarding path', async () => {
    const { service, attempt, meta, getState } = setup({ superseded: true });
    await expect(service.runRemainingSteps(attempt, true)).rejects.toMatchObject({ status: 409 });
    expect(meta.subscribeApp).not.toHaveBeenCalled();
    expect(getState().business.whatsappPhoneNumberId).toBe('old-phone');
  });

  it('rechecks WABA membership before resuming a Facebook activation', async () => {
    const { service, attempt, meta } = setup({ missingPhone: true });
    await expect(service.runRemainingSteps(attempt, true)).rejects.toMatchObject({ status: 400 });
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled();
  });
  it('changes the effective primary atomically while retaining the other connected phone', async () => {
    const { service, attempt, getState } = setup();
    await service.runRemainingSteps(attempt, false);
    expect(getState().phones.filter((p: any) => p.isPrimary).map((p: any) => p.phoneNumberId)).toEqual(['new-phone']);
    expect(getState().phones).toHaveLength(2);
    expect(getState().business.whatsappPhoneNumberId).toBe('new-phone');
  });

  it('leaves existing credentials and primary untouched if the phone persistence fails', async () => {
    const { service, attempt, getState } = setup({ failPhoneWrite: true });
    await expect(service.runRemainingSteps(attempt, false)).rejects.toThrow('phone write unavailable');
    expect(getState().business.whatsappPhoneNumberId).toBe('old-phone');
    expect(getState().accounts).toHaveLength(1);
    expect(getState().phones[0].isPrimary).toBe(true);
  });

  it('rejects a different tenant owner before any Meta registration or stored credential change', async () => {
    const { service, attempt, meta, getState } = setup({ owner: 'business-2' });
    await expect(service.runRemainingSteps(attempt, false)).rejects.toMatchObject({ status: 409 });
    expect(meta.subscribeApp).not.toHaveBeenCalled();
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled();
    expect(getState().business.whatsappPhoneNumberId).toBe('old-phone');
  });

  it('preserves the known PIN when reconnecting an already registered phone', async () => {
    const { service, attempt, meta, getState } = setup({ registered: true });
    attempt.phoneNumberId = 'old-phone'; attempt.wabaId = 'old-waba';
    await service.runRemainingSteps(attempt, false);
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled();
    expect(getState().business.whatsappMetaPinHash).toBe('known-pin');
  });

  it('requires special Embedded Signup for a Business App number not connected to Cloud API', async () => {
    const { service, attempt, meta, getState } = setup({ businessApp: true, cloud: false });
    await expect(service.runRemainingSteps(attempt, false)).rejects.toMatchObject({ status: 400 });
    expect(meta.subscribeApp).not.toHaveBeenCalled();
    expect(getState().business.whatsappPhoneNumberId).toBe('old-phone');
  });
});
