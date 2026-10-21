import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';
import { TenantResolverService } from './tenant-resolver.service';

describe('one active WhatsApp number', () => {
  function setup() {
    const account = { id: 'account', businessId: 'business-1', wabaId: 'waba', tokenEnc: 'encrypted', connectionMode: 'FULL_MIGRATION' };
    const phones = [
      { id: 'old', phoneNumberId: 'old-phone', isPrimary: false, whatsappAccountId: 'account', whatsappAccount: account },
      { id: 'new', phoneNumberId: 'new-phone', isPrimary: true, whatsappAccountId: 'account', whatsappAccount: account },
    ];
    const prisma: any = {
      phoneNumber: { findUnique: jest.fn(async ({ where }: any) => phones.find(p => p.phoneNumberId === where.phoneNumberId) ?? null) },
      business: { findUnique: jest.fn(async () => null) },
    };
    const config: any = { get: (key: string) => key === 'PHONE_NUMBER_SCHEMA_ENABLED' ? true : 'platform-phone' };
    const resolver = new WhatsappCredentialResolver(prisma, config, { decrypt: () => 'access-token' } as any);
    return { resolver, tenant: new TenantResolverService(resolver, config), prisma };
  }
  it('keeps the former number out of inbound tenant and platform control routing', async () => {
    const { resolver, tenant, prisma } = setup();
    await expect(resolver.resolveByPhoneNumberId('old-phone')).resolves.toBeNull();
    await expect(tenant.resolve('old-phone')).resolves.toEqual({ kind: 'unknown', phoneNumberId: 'old-phone' });
    expect(prisma.business.findUnique).not.toHaveBeenCalled();
    await expect(tenant.resolve('new-phone')).resolves.toMatchObject({ kind: 'tenant', businessId: 'business-1', phoneNumberId: 'new-phone' });
  });
  it('refuses outbound credentials for the former number and returns the selected number credentials', async () => {
    const { resolver } = setup();
    await expect(resolver.getCredentialsForPhoneNumber('old-phone')).resolves.toBeNull();
    await expect(resolver.getCredentialsForPhoneNumber('new-phone')).resolves.toMatchObject({ phoneNumberId: 'new-phone', token: 'access-token' });
  });
});
