import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { MetaGraphService } from './meta-graph.service';

describe('MetaGraphService account discovery', () => {
  let service: MetaGraphService;
  let fetchMock: jest.SpyInstance;

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  beforeEach(() => {
    service = new MetaGraphService(
      new ConfigService<EnvConfig, true>({ META_API_VERSION: 'v25.0' }),
    );
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => jest.restoreAllMocks());

  it('discovers the documented system-user client business without requesting user portfolios', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'system-user', client_business_id: 'client-business' }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'client-waba', name: 'Shop' }] }));
    await expect(service.getSharedWhatsappAccounts('system-token')).resolves.toEqual([{
      wabaId: 'client-waba', wabaName: 'Shop', businessPortfolioId: 'client-business', businessPortfolioName: 'client-business', accountReviewStatus: null,
    }]);
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'https://graph.facebook.com/v25.0/me?fields=client_business_id',
      'https://graph.facebook.com/v25.0/client-business/owned_whatsapp_business_accounts?fields=id%2Cname%2Caccount_review_status',
    ]);
  });

  it('surfaces a failed system-user identity lookup without trying a user-token fallback', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'Token expired' } }, 401));
    await expect(service.getSharedWhatsappAccounts('expired-token')).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves Meta permission errors instead of reporting no shared accounts', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'legacy-user' }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'business-1', name: 'Business' }] }))
      .mockResolvedValueOnce(jsonResponse({
        error: { code: 200, message: 'Requires advanced access to whatsapp_business_management' },
      }, 403));

    await expect(service.getSharedWhatsappAccounts('test-token')).rejects.toMatchObject({
      message: 'Requires advanced access to whatsapp_business_management',
      status: 403,
    });
  });

  it('returns accounts from accessible portfolios when another portfolio fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'legacy-user' }))
      .mockResolvedValueOnce(jsonResponse({ data: [
        { id: 'business-1', name: 'Unavailable' },
        { id: 'business-2', name: 'Available' },
      ] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Access denied' } }, 403))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'waba-2', name: 'Store' }] }));

    await expect(service.getSharedWhatsappAccounts('test-token')).resolves.toEqual([{
      wabaId: 'waba-2',
      wabaName: 'Store',
      businessPortfolioId: 'business-2',
      businessPortfolioName: 'Available',
      accountReviewStatus: null,
    }]);
  });

  it('does not turn a partial empty discovery into a definitive no-accounts result', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'legacy-user' }))
      .mockResolvedValueOnce(jsonResponse({ data: [
        { id: 'business-1', name: 'Empty' },
        { id: 'business-2', name: 'Unavailable' },
      ] }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Meta temporarily unavailable' } }, 503));

    await expect(service.getSharedWhatsappAccounts('test-token')).rejects.toBeInstanceOf(HttpException);
  });

  it('returns an empty list when discovery succeeds and there are no accounts', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'legacy-user' }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'business-1', name: 'Empty' }] }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }));

    await expect(service.getSharedWhatsappAccounts('test-token')).resolves.toEqual([]);
  });
});

describe('MetaGraphService phone management', () => {
  let service: MetaGraphService;
  let fetchMock: jest.SpyInstance;
  const response = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
  beforeEach(() => {
    service = new MetaGraphService(new ConfigService<EnvConfig, true>({ META_API_VERSION: 'v25.0' }));
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  it('creates the phone in the selected WABA with the documented Meta payload', async () => {
    fetchMock.mockResolvedValue(response({ id: 'phone-2' }));
    await expect(service.addPhoneNumber('waba-1', {
      countryCode: '234', phoneNumber: '8012345678', displayName: 'Shop',
    }, 'token')).resolves.toEqual({ id: 'phone-2' });
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v25.0/waba-1/phone_numbers');
    expect(request.method).toBe('POST');
    expect(JSON.parse(request.body)).toEqual({ cc: '234', phone_number: '8012345678', verified_name: 'Shop' });
    expect(request.headers.Authorization).toBe('Bearer token');
  });

  it.each(['SMS', 'VOICE'] as const)('requests %s OTP using the documented language and method', async (method) => {
    fetchMock.mockResolvedValue(response({ success: true }));
    await expect(service.requestPhoneNumberCode('phone-1', method, 'token')).resolves.toEqual({ success: true });
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v25.0/phone-1/request_code');
    expect(JSON.parse(request.body)).toEqual({ code_method: method, language: 'en_US' });
  });

  it('verifies the OTP without treating verification as Cloud API registration', async () => {
    fetchMock.mockResolvedValue(response({ success: true }));
    await expect(service.verifyPhoneNumberCode('phone-1', '123456', 'token')).resolves.toEqual({ success: true });
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v25.0/phone-1/verify_code');
    expect(JSON.parse(request.body)).toEqual({ code: '123456' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads every phone page and includes verification and connection metadata', async () => {
    fetchMock.mockResolvedValueOnce(response({
      data: [{ id: 'phone-1', code_verification_status: 'NOT_VERIFIED' }],
      paging: { next: 'https://graph.facebook.com/v25.0/waba-1/phone_numbers?after=page2&access_token=do-not-forward' },
    })).mockResolvedValueOnce(response({ data: [{ id: 'phone-2', platform_type: 'CLOUD_API', is_on_biz_app: true }] }));
    await expect(service.getPhoneNumbersForWaba('waba-1', 'token')).resolves.toEqual([
      { id: 'phone-1', code_verification_status: 'NOT_VERIFIED' },
      { id: 'phone-2', platform_type: 'CLOUD_API', is_on_biz_app: true },
    ]);
    expect(fetchMock.mock.calls[0][0]).toContain('code_verification_status');
    expect(fetchMock.mock.calls[1][0]).not.toContain('access_token');
  });

  it('deduplicates phone IDs across pages while preserving the first occurrence', async () => {
    fetchMock.mockResolvedValueOnce(response({ data: [{ id: 'phone-1', status: 'FIRST' }], paging: { next: 'https://graph.facebook.com/v25.0/waba-1/phone_numbers?after=p2' } }))
      .mockResolvedValueOnce(response({ data: [{ id: 'phone-1', status: 'DUPLICATE' }, { id: 'phone-2' }] }));
    await expect(service.getPhoneNumbersForWaba('waba-1', 'token')).resolves.toEqual([{ id: 'phone-1', status: 'FIRST' }, { id: 'phone-2' }]);
  });

  it('reads every portfolio and WABA page', async () => {
    fetchMock.mockResolvedValueOnce(response({ id: 'legacy-user' })).mockResolvedValueOnce(response({ data: [{ id: 'biz-1', name: 'One' }], paging: { next: 'https://graph.facebook.com/v25.0/me/businesses?after=p2' } }))
      .mockResolvedValueOnce(response({ data: [{ id: 'biz-2', name: 'Two' }] }))
      .mockResolvedValueOnce(response({ data: [{ id: 'waba-1' }], paging: { next: 'https://graph.facebook.com/v25.0/biz-1/owned_whatsapp_business_accounts?after=p2' } }))
      .mockResolvedValueOnce(response({ data: [{ id: 'waba-2' }] }))
      .mockResolvedValueOnce(response({ data: [{ id: 'waba-3' }] }));
    expect((await service.getSharedWhatsappAccounts('token')).map((waba) => waba.wabaId)).toEqual(['waba-1', 'waba-2', 'waba-3']);
  });

  it('never follows pagination to a different host or collection', async () => {
    fetchMock.mockResolvedValue(response({ data: [], paging: { next: 'https://attacker.invalid/capture?access_token=token' } }));
    await expect(service.getPhoneNumbersForWaba('waba-1', 'token')).rejects.toMatchObject({ status: 502 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
