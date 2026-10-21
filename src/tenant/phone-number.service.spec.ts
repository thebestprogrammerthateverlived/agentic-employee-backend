import { PhoneNumberService } from './phone-number.service';

function setup(options: { missingToken?: boolean; unauthorized?: boolean; foreignOwner?: boolean; failCreate?: boolean; fillCap?: boolean } = {}) {
  let state: any = {
    phones: [{ id: 'old', phoneNumberId: 'old-phone', whatsappAccountId: 'wa-1', isPrimary: true }],
    business: { id: 'business-1', whatsappPhoneNumberId: 'old-phone', whatsappWabaId: 'waba-1' },
  };
  const account = () => ({
    id: 'wa-1', businessId: 'business-1', wabaId: 'waba-1', tokenEnc: options.missingToken ? '' : 'encrypted-token',
    maxPhoneNumbers: 2, connectionMode: 'FULL_MIGRATION', phoneNumbers: state.phones,
  });
  const prisma: any = {
    whatsappAccount: { findFirst: jest.fn(async () => account()), findUnique: jest.fn(async () => account()) },
    business: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async ({ where }: any) => where.id ? state.business : null),
      update: jest.fn(async ({ data }: any) => Object.assign(state.business, data)),
    },
    phoneNumber: {
      findUnique: jest.fn(async () => options.foreignOwner ? { whatsappAccount: { businessId: 'business-2' } } : null),
      updateMany: jest.fn(async ({ data }: any) => { state.phones.forEach((phone: any) => Object.assign(phone, data)); return { count: state.phones.length }; }),
      create: jest.fn(async ({ data }: any) => {
        if (options.failCreate) throw new Error('create unavailable');
        const created = { id: 'new', ...data }; state.phones.push(created); return created;
      }),
    },
  };
  prisma.$transaction = jest.fn(async (run: any) => {
    if (options.fillCap) state.phones.push({ id: 'concurrent', phoneNumberId: 'concurrent-phone', isPrimary: false });
    const before = structuredClone(state);
    try { return await run(prisma); } catch (error) { state = before; throw error; }
  });
  const meta: any = {
    getPhoneNumbersForWaba: jest.fn(async () => options.unauthorized ? [] : [{ id: 'new-phone', display_phone_number: '+2348012345678' }]),
    getPhoneNumberInfo: jest.fn(async () => ({
      display_phone_number: '+2348012345678', verified_name: 'Verified Shop', status: 'CONNECTED', platform_type: 'CLOUD_API', is_on_biz_app: false,
    })),
  };
  const service = new PhoneNumberService(prisma, { decrypt: () => 'tenant-token' } as any, meta, { del: async () => 1 } as any);
  return { service, prisma, meta, state: () => state };
}

describe('Legacy tenant number linking', () => {
  it('rejects a phone ID outside the tenant token WABA before creating a routing record', async () => {
    const { service, state } = setup({ unauthorized: true });
    await expect(service.addNumber('business-1', { phoneNumberId: 'new-phone' })).rejects.toMatchObject({ status: 403 });
    expect(state().phones.map((phone: any) => phone.phoneNumberId)).toEqual(['old-phone']);
  });

  it('validates membership with the stored tenant token and uses live phone identity', async () => {
    const { service, meta, state } = setup();
    await service.addNumber('business-1', { phoneNumberId: 'new-phone', displayPhone: 'spoofed' });
    expect(meta.getPhoneNumbersForWaba).toHaveBeenCalledWith('waba-1', 'tenant-token');
    expect(state().phones[1].displayPhone).toBe('+2348012345678');
  });

  it('directs callers to reconnect when the WABA token is missing', async () => {
    const { service, state } = setup({ missingToken: true });
    await expect(service.addNumber('business-1', { phoneNumberId: 'new-phone' })).rejects.toThrow(/Facebook/);
    expect(state().phones).toHaveLength(1);
  });

  it('rechecks the number cap inside the transaction after concurrent additions', async () => {
    const { service, state } = setup({ fillCap: true });
    await expect(service.addNumber('business-1', { phoneNumberId: 'new-phone' })).rejects.toMatchObject({ status: 403 });
    expect(state().phones.some((phone: any) => phone.phoneNumberId === 'new-phone')).toBe(false);
  });

  it('changes the primary phone and legacy credentials together', async () => {
    const { service, state } = setup();
    await service.addNumber('business-1', { phoneNumberId: 'new-phone', isPrimary: true });
    expect(state().phones.filter((phone: any) => phone.isPrimary).map((phone: any) => phone.phoneNumberId)).toEqual(['new-phone']);
    expect(state().business.whatsappPhoneNumberId).toBe('new-phone');
  });

  it('rejects an ID already owned by another application tenant', async () => {
    const { service, state } = setup({ foreignOwner: true });
    await expect(service.addNumber('business-1', { phoneNumberId: 'new-phone' })).rejects.toMatchObject({ status: 403 });
    expect(state().phones).toHaveLength(1);
  });

  it('rolls back primary changes when local creation fails', async () => {
    const { service, state } = setup({ failCreate: true });
    await expect(service.addNumber('business-1', { phoneNumberId: 'new-phone', isPrimary: true })).rejects.toThrow('create unavailable');
    expect(state().phones[0].isPrimary).toBe(true);
    expect(state().business.whatsappPhoneNumberId).toBe('old-phone');
  });
});
