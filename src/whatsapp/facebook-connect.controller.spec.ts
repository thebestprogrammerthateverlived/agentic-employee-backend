import { FacebookConnectController } from './facebook-connect.controller';

function setup() {
  const attempts: any[] = [{
    id: 'consent-1', businessId: 'business-1', esVersion: 'flb',
    tokenEnc: 'encrypted-token', wabaId: null, phoneNumberId: null,
    completedAt: null, createdAt: new Date('2026-10-20'), exchangeSteps: {
      token_exchange: { status: 'done', at: '2026-10-20' },
    },
  }];
  const matches = (row: any, where: any) => Object.entries(where ?? {}).every(([key, value]: any) => {
    if (value && typeof value === 'object' && 'not' in value) return row[key] !== value.not;
    return row[key] === value;
  });
  const prisma: any = {
    onboardingAttempt: {
      findFirst: jest.fn(async ({ where }: any) => [...attempts].reverse().find((a) => matches(a, where)) ?? null),
      findUnique: jest.fn(async ({ where }: any) => attempts.find((a) => a.id === where.id) ?? null),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => attempts.find((a) => a.id === where.id)),
      create: jest.fn(async ({ data }: any) => {
        const result = { ...data, id: `attempt-${attempts.length + 1}`, completedAt: null, createdAt: new Date() };
        attempts.push(result); return result;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = attempts.find((a) => a.id === where.id);
        Object.assign(row, data); return { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = attempts.filter((a) => matches(a, where));
        rows.forEach((a) => Object.assign(a, data)); return { count: rows.length };
      }),
    },
    whatsappAccount: { findUnique: jest.fn(async () => null) },
    phoneNumber: { findUnique: jest.fn(async () => null) },
    business: { findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null) },
  };
  const meta: any = {
    exchangeCodeForToken: jest.fn(async () => ({ accessToken: 'new-token' })),
    getSharedWhatsappAccounts: jest.fn(async () => [{
      wabaId: '11111', wabaName: 'Shop', businessPortfolioId: '99999', businessPortfolioName: 'Owner',
    }]),
    getPhoneNumbersForWaba: jest.fn(async () => [{
      id: '22222', display_phone_number: '+234123456789', code_verification_status: 'VERIFIED',
    }]),
    addPhoneNumber: jest.fn(async () => ({ id: '33333' })),
    requestPhoneNumberCode: jest.fn(async () => ({ success: true })),
    verifyPhoneNumberCode: jest.fn(async () => ({ success: true })),
  };
  prisma.$transaction = jest.fn(async (action: any) => action(prisma));
  const onboarding: any = {
    withActivationLock: jest.fn(async (_businessId: string, action: any) => action()),
    runActivation: jest.fn(async (_businessId: string, select: any) => { const { attempt, resumed } = await select(); return onboarding.runRemainingSteps(attempt, resumed); }),
    enforceOnboardingCap: jest.fn(async () => undefined),
    getIncompleteAttempt: jest.fn(async () => null),
    runRemainingSteps: jest.fn(async (attempt: any) => ({
      success: true, attemptId: attempt.id, phoneNumber: '+234123456789', resumed: false,
    })),
  };
  const redis: any = { set: jest.fn(async () => 'OK'), eval: jest.fn(async () => 1) };
  const controller = new FacebookConnectController(prisma, meta, {
    encrypt: (token: string) => `encrypted-${token}`, decrypt: () => 'access-token',
  } as any, onboarding);
  return { controller, prisma, attempts, meta, onboarding, redis };
}

const selection = { attemptId: 'consent-1', wabaId: '11111', phoneNumberId: '22222' };

describe('Facebook Connect consent and asset management', () => {
  it('rejects a second activation while a connection is being changed', async () => {
    const { controller, prisma, onboarding } = setup();
    onboarding.runActivation.mockRejectedValueOnce({ status: 409 });
    await expect(controller.activate('business-1', selection)).rejects.toMatchObject({ status: 409 });
    expect(onboarding.runRemainingSteps).not.toHaveBeenCalled();
    expect(prisma.onboardingAttempt.update).not.toHaveBeenCalled();
  });
  it.each(['assets', 'addPhoneNumber', 'requestCode', 'verifyCode', 'activate'])(
    'rejects an Embedded Signup-retired Facebook consent at %s', async (method) => {
      const { controller, attempts } = setup();
      Object.assign(attempts[0], { completedAt: new Date(), lastError: 'Superseded by a newer Embedded Signup authorization.' });
      attempts.push({ id: 'special-consent', businessId: 'business-1', esVersion: 'v4', tokenEnc: 'special-token' });
      const args = method === 'assets' ? 'consent-1' : {
        ...selection, countryCode: '234', phoneNumber: '8012345678', displayName: 'Shop', codeMethod: 'SMS', code: '123456',
      };
      await expect((controller as any)[method]('business-1', args)).rejects.toMatchObject({ status: 409 });
    },
  );
  it('allows an empty account list so the frontend can explain how to add assets', async () => {
    const { controller, meta } = setup();
    meta.getSharedWhatsappAccounts.mockResolvedValue([]);
    await expect(controller.exchange('business-1', { code: 'fresh-code' })).resolves.toEqual({
      attemptId: 'attempt-2', assets: [],
    });
  });

  it('hides retired consent from Facebook recovery status', async () => {
    const { controller, attempts } = setup();
    Object.assign(attempts[0], { completedAt: new Date(), lastError: 'Superseded by a newer Embedded Signup authorization.' });
    await expect(controller.status('business-1')).resolves.toEqual({ hasIncomplete: false, attemptId: null });
  });

  it('reports a saved Facebook consent before any number has been selected', async () => {
    const { controller } = setup();
    await expect(controller.status('business-1')).resolves.toEqual({ hasIncomplete: true, attemptId: 'consent-1' });
  });

  it('reopens management using the newest completed consent', async () => {
    const { controller, attempts } = setup();
    attempts[0].completedAt = new Date();
    await expect(controller.assets('business-1')).resolves.toMatchObject({
      attemptId: 'consent-1', assets: [{ phoneNumbers: [{ id: '22222', verificationStatus: 'VERIFIED' }] }],
    });
  });

  it('rejects a consent owned by another tenant before reading assets', async () => {
    const { controller, meta } = setup();
    await expect(controller.assets('business-2', 'consent-1')).rejects.toMatchObject({ status: 404 });
    expect(meta.getSharedWhatsappAccounts).not.toHaveBeenCalled();
  });

  it('rejects superseded consent instead of activating with a different token', async () => {
    const { controller, attempts, onboarding } = setup();
    attempts.push({ ...attempts[0], id: 'consent-2' });
    await expect(controller.activate('business-1', selection)).rejects.toMatchObject({ status: 409 });
    expect(onboarding.runRemainingSteps).not.toHaveBeenCalled();
  });

  it('rejects a number outside the selected WABA before saving the selection', async () => {
    const { controller, prisma, onboarding } = setup();
    await expect(controller.activate('business-1', { ...selection, phoneNumberId: '77777' })).rejects.toMatchObject({ status: 400 });
    expect(prisma.onboardingAttempt.update).not.toHaveBeenCalled();
    expect(onboarding.runRemainingSteps).not.toHaveBeenCalled();
  });

  it('rejects WABAs already assigned to another application tenant', async () => {
    const { controller, prisma } = setup();
    prisma.whatsappAccount.findUnique.mockResolvedValue({ businessId: 'business-2' });
    await expect(controller.activate('business-1', selection)).rejects.toMatchObject({ status: 409 });
    expect(prisma.onboardingAttempt.update).not.toHaveBeenCalled();
  });

  it('rejects phone records already assigned to another tenant', async () => {
    const { controller, prisma } = setup();
    prisma.phoneNumber.findUnique.mockResolvedValue({ whatsappAccount: { businessId: 'business-2' } });
    await expect(controller.activate('business-1', selection)).rejects.toMatchObject({ status: 409 });
  });

  it('rejects phones owned by another tenant in the legacy Business columns', async () => {
    const { controller, prisma, onboarding } = setup();
    prisma.business.findUnique.mockResolvedValue({ id: 'business-2' });
    await expect(controller.activate('business-1', selection)).rejects.toMatchObject({ status: 409 });
    expect(onboarding.runRemainingSteps).not.toHaveBeenCalled();
  });

  it('rejects WABAs owned by another tenant in the legacy Business columns', async () => {
    const { controller, prisma } = setup();
    prisma.business.findFirst.mockResolvedValue({ id: 'business-2' });
    await expect(controller.activate('business-1', selection)).rejects.toMatchObject({ status: 409 });
  });

  it('clears phone-bound progress when changing a failed selection', async () => {
    const { controller, attempts, onboarding } = setup();
    Object.assign(attempts[0], {
      wabaId: '11111', phoneNumberId: '33333', verifiedMode: 'coexistence', pinHash: 'old-pin',
      exchangeSteps: { token_exchange: { status: 'done' }, register: { status: 'done' }, fetch_info: { status: 'done', displayName: 'Old' } },
    });
    await controller.activate('business-1', selection);
    const activated = onboarding.runRemainingSteps.mock.calls[0][0];
    expect(activated.phoneNumberId).toBe('22222');
    expect(activated.verifiedMode).toBeNull();
    expect(activated.pinHash).toBeNull();
    expect(activated.exchangeSteps).toEqual({ token_exchange: { status: 'done' } });
  });

  it('uses a fresh activation attempt when switching an already completed connection', async () => {
    const { controller, attempts, onboarding } = setup();
    attempts[0].completedAt = new Date();
    const result = await controller.activate('business-1', selection);
    expect(result.success).toBe(true);
    expect(result.attemptId).not.toBe('consent-1');
    expect(attempts[0].wabaId).toBeNull();
    expect(onboarding.runRemainingSteps.mock.calls[0][0].tokenEnc).toBe('encrypted-token');
  });

  it('adds a number through Meta using only a WABA in this consent', async () => {
    const { controller, meta } = setup();
    await expect(controller.addPhoneNumber('business-1', {
      attemptId: 'consent-1', wabaId: '11111', countryCode: '234', phoneNumber: '8012345678', displayName: 'Shop',
    })).resolves.toEqual({ id: '33333' });
    expect(meta.addPhoneNumber).toHaveBeenCalledWith('11111', { countryCode: '234', phoneNumber: '8012345678', displayName: 'Shop' }, 'access-token');
  });

  it('does not add numbers to a WABA absent from this consent', async () => {
    const { controller, meta } = setup();
    await expect(controller.addPhoneNumber('business-1', {
      attemptId: 'consent-1', wabaId: '77777', countryCode: '234', phoneNumber: '8012345678', displayName: 'Shop',
    })).rejects.toMatchObject({ status: 400 });
    expect(meta.addPhoneNumber).not.toHaveBeenCalled();
  });

  it.each(['SMS', 'VOICE'] as const)('requests a %s verification code for an authorized number', async (codeMethod) => {
    const { controller, meta } = setup();
    await expect(controller.requestCode('business-1', { ...selection, codeMethod })).resolves.toEqual({ success: true });
    expect(meta.requestPhoneNumberCode).toHaveBeenCalledWith('22222', codeMethod, 'access-token');
  });

  it('verifies a code for an authorized number', async () => {
    const { controller, meta } = setup();
    await expect(controller.verifyCode('business-1', { ...selection, code: '123456' })).resolves.toEqual({ success: true });
    expect(meta.verifyPhoneNumberCode).toHaveBeenCalledWith('22222', '123456', 'access-token');
  });

  it.each(['requestCode', 'verifyCode'])('rejects unauthorized number on %s', async (method) => {
    const { controller, meta } = setup();
    await expect((controller as any)[method]('business-1', {
      ...selection, phoneNumberId: '77777', codeMethod: 'SMS', code: '123456',
    })).rejects.toMatchObject({ status: 400 });
    expect(meta.requestPhoneNumberCode).not.toHaveBeenCalled();
    expect(meta.verifyPhoneNumberCode).not.toHaveBeenCalled();
  });
});
