import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../common/config/env.config';

import { WhatsappSenderService } from './whatsapp-sender.service';
import { WhatsappRecipientPolicyService } from './whatsapp-recipient-policy.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';

describe('WhatsappSenderService mandatory recipient policy', () => {
  const ctx = { phoneNumberId: 'number-a', token: 'test-token' };
  const to = '+2348012345678';
  const message = { type: 'text' as const, body: 'Reply' };
  let fetchMock: jest.SpyInstance;
  let policy: { assertCanSend: jest.Mock };
  let redis: { incr: jest.Mock; expire: jest.Mock; set: jest.Mock };
  let retryQueue: { enqueue: jest.Mock };
  let credentials: { getCredentialsForPhoneNumber: jest.Mock; resolveByPhoneNumberId: jest.Mock };

  function sender(rateEnabled = false, recipientPolicy: any = policy): WhatsappSenderService {
    return new WhatsappSenderService(
      new ConfigService<EnvConfig, true>({ WHATSAPP_RATE_LIMIT_ENABLED: rateEnabled, META_API_VERSION: 'test' }),
      redis as any,
      credentials as any,
      retryQueue as any,
      recipientPolicy,
    );
  }

  beforeEach(() => {
    delete process.env.WHATSAPP_DEV_LOG_ONLY;
    policy = { assertCanSend: jest.fn().mockResolvedValue(undefined) };
    redis = { incr: jest.fn().mockResolvedValue(1), expire: jest.fn(), set: jest.fn().mockResolvedValue('OK') };
    retryQueue = { enqueue: jest.fn() };
    credentials = {
      getCredentialsForPhoneNumber: jest.fn().mockResolvedValue(ctx),
      resolveByPhoneNumberId: jest.fn().mockResolvedValue({ businessId: 'business', phoneNumberId: ctx.phoneNumberId }),
    };
    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Unexpected external fetch: test must explicitly permit transport');
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.WHATSAPP_DEV_LOG_ONLY;
  });

  it('blocks raw sends before transport when durable policy refuses', async () => {
    policy.assertCanSend.mockRejectedValue(new Error('opted_out'));
    await expect(sender().send(ctx, to, message)).rejects.toThrow('opted_out');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cannot disable policy by disabling rate limits', async () => {
    policy.assertCanSend.mockRejectedValue(new Error('window_closed'));
    await expect(sender().sendMessageRateLimited(ctx.phoneNumberId, to, message, { ctx, businessId: 'business' }))
      .rejects.toThrow('window_closed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks policy even in development log-only mode', async () => {
    process.env.WHATSAPP_DEV_LOG_ONLY = 'true';
    policy.assertCanSend.mockRejectedValue(new Error('opted_out'));
    await expect(sender().send(ctx, to, message)).rejects.toThrow('opted_out');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects mismatched sender context before queuing or transport', async () => {
    await expect(sender().sendMessageRateLimited('number-b', to, message, { ctx, businessId: 'business' }))
      .rejects.toThrow(/sender|phoneNumberId/i);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(retryQueue.enqueue).not.toHaveBeenCalled();
  });

  it('checks policy before enqueuing a rate-limited message', async () => {
    redis.incr.mockResolvedValue(31);
    policy.assertCanSend.mockRejectedValue(new Error('opted_out'));
    await expect(sender(true).sendMessageRateLimited(ctx.phoneNumberId, to, message, { ctx, businessId: 'business' }))
      .rejects.toThrow('opted_out');
    expect(retryQueue.enqueue).not.toHaveBeenCalled();
  });

  it('preserves the actual sender and purpose in a queued retry', async () => {
    redis.incr.mockResolvedValue(31);
    await expect(sender(true).sendMessageRateLimited(ctx.phoneNumberId, to, message, {
      ctx, businessId: 'business', purpose: 'proactive',
    })).resolves.toEqual({ queued: true });
    expect(retryQueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumberId: 'number-a', customerPhone: to, purpose: 'proactive',
    }));
  });

  it('never detaches configured templates into retries without delivery authorization context', async () => {
    redis.incr.mockResolvedValue(31);
    await expect(sender(true).sendMessageRateLimited(ctx.phoneNumberId, to,
      { type: 'template', templateName: 'configured_payment', language: 'en_US' },
      { businessId: 'business', purpose: 'proactive' })).rejects.toThrow(/rate limit/i);
    expect(retryQueue.enqueue).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rechecks policy before every transient transport retry', async () => {
    jest.useFakeTimers();
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"code":131000}}', { status: 500 }));
    policy.assertCanSend.mockImplementation(async () => {
      if (fetchMock.mock.calls.length > 0) throw new Error('window_closed');
    });
    const pending = sender().send(ctx, to, message);
    const assertion = expect(pending).rejects.toThrow('window_closed');
    await jest.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rechecks expected merchant before a transport retry after reassignment', async () => {
    jest.useFakeTimers();
    fetchMock.mockImplementation(async () => {
      credentials.resolveByPhoneNumberId.mockResolvedValue({ businessId: 'different-business', phoneNumberId: ctx.phoneNumberId });
      return new Response('{"error":{"code":131000}}', { status: 500 });
    });
    const pending = sender().sendMessageRateLimited(ctx.phoneNumberId, to, message, { businessId: 'business' });
    const assertion = expect(pending).rejects.toThrow(/business|belong/i);
    await jest.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('passes proactive purpose through both public send paths', async () => {
    fetchMock.mockResolvedValue(new Response('{"messages":[{"id":"message-1"}]}'));
    await sender().sendMessageRateLimited(ctx.phoneNumberId, to, message, { ctx, businessId: 'business', purpose: 'proactive' });
    expect(policy.assertCanSend).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumberId: ctx.phoneNumberId, to, messageType: 'text', purpose: 'proactive',
    }));
  });

  it('blocks an actual durable STOP through the real policy and raw sender', async () => {
    const recipientPolicy = new WhatsappRecipientPolicyService({
      whatsappRecipientState: {
        findUnique: jest.fn().mockResolvedValue({
          phoneNumberId: ctx.phoneNumberId, recipientPhone: to,
          lastInboundAt: new Date(), optedOutAt: new Date(), optedInAt: null,
        }),
      },
    } as any);
    await expect(sender(false, recipientPolicy).send(ctx, to, message))
      .rejects.toMatchObject({ reason: 'opted_out' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops a real transport retry when the durable 24-hour window expires during backoff', async () => {
    const now = new Date('2026-10-21T12:00:00.000Z');
    jest.useFakeTimers().setSystemTime(now);
    const recipientPolicy = new WhatsappRecipientPolicyService({
      whatsappRecipientState: {
        findUnique: jest.fn().mockResolvedValue({
          phoneNumberId: ctx.phoneNumberId, recipientPhone: to,
          lastInboundAt: new Date(now.getTime() - 86_400_000 + 200),
          optedOutAt: null, optedInAt: null,
        }),
      },
    } as any);
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"code":131000}}', { status: 500 }));
    const assertion = expect(sender(false, recipientPolicy).send(ctx, to, message))
      .rejects.toMatchObject({ reason: 'window_closed' });
    await jest.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a store outage closed at the actual transport boundary', async () => {
    const recipientPolicy = new WhatsappRecipientPolicyService({
      whatsappRecipientState: { findUnique: jest.fn().mockRejectedValue(new Error('database down')) },
    } as any);
    await expect(sender(false, recipientPolicy).sendMessageRateLimited(ctx.phoneNumberId, to, message, { ctx, businessId: 'business' }))
      .rejects.toMatchObject({ status: 503 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a context-only tenant shortcut even when recipient policy permits sending', async () => {
    fetchMock.mockResolvedValue(new Response('{"messages":[{"id":"leaked"}]}'));
    await expect(sender().sendMessageRateLimited(ctx.phoneNumberId, to, message, { ctx }))
      .rejects.toThrow(/business|identity|tenant/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('refuses a number reassigned to another tenant before accessing its token', async () => {
    credentials.resolveByPhoneNumberId.mockResolvedValue({ businessId: 'business-b', phoneNumberId: ctx.phoneNumberId });
    await expect(sender().getTenantContextForNumber(ctx.phoneNumberId, 'business-a'))
      .rejects.toThrow(/business|tenant|belong/i);
    expect(credentials.getCredentialsForPhoneNumber).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks actual resolver ownership even for a supplied stale context with open window and opt-in', async () => {
    const config = new ConfigService<EnvConfig, true>({ WHATSAPP_RATE_LIMIT_ENABLED: false, META_API_VERSION: 'test', PHONE_NUMBER_SCHEMA_ENABLED: false });
    const database = { business: { findUnique: jest.fn().mockResolvedValue({ id: 'business-b' }) } };
    const encryption = { decrypt: jest.fn().mockReturnValue('business-b-token') };
    const resolver = new WhatsappCredentialResolver(database as any, config, encryption as any);
    const actualPolicy = new WhatsappRecipientPolicyService({
      whatsappRecipientState: { findUnique: jest.fn().mockResolvedValue({ lastInboundAt: new Date(), optedInAt: new Date(), optedOutAt: null }) },
    } as any);
    const actualSender = new WhatsappSenderService(config, redis as any, resolver, undefined, actualPolicy);
    await expect(actualSender.sendMessageRateLimited(ctx.phoneNumberId, to, message, {
      ctx, businessId: 'business-a', purpose: 'proactive',
    })).rejects.toThrow(/business|tenant|belong/i);
    expect(encryption.decrypt).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not let a caller label an arbitrary context as the control sender', async () => {
    const config = new ConfigService<EnvConfig, true>({
      WHATSAPP_RATE_LIMIT_ENABLED: false, META_API_VERSION: 'test',
      PLATFORM_CONTROL_PHONE_NUMBER_ID: 'actual-control', PLATFORM_CONTROL_TOKEN: 'control-token',
    });
    const actualSender = new WhatsappSenderService(config, redis as any, credentials as any, undefined, policy as any);
    await expect(actualSender.sendMessageRateLimited(ctx.phoneNumberId, to, message, { ctx, useControl: true }))
      .rejects.toThrow(/control|sender|phoneNumberId/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('never decrypts a newly reassigned tenant token between ownership and credential reads (new schema %s)', async (newSchema) => {
    let owner = 'business-a';
    const config = new ConfigService<EnvConfig, true>({
      WHATSAPP_RATE_LIMIT_ENABLED: false, META_API_VERSION: 'test', PHONE_NUMBER_SCHEMA_ENABLED: newSchema,
    });
    const database = {
      phoneNumber: { findUnique: jest.fn(async ({ where, select }: any) => {
        if (where.whatsappAccount?.businessId && where.whatsappAccount.businessId !== owner) return null;
        const row = {
          id: 'phone-row', isPrimary: true, whatsappAccountId: 'account-row', language: 'auto',
          greeting: null, tone: null, customInstructions: null,
          whatsappAccount: { id: 'account-row', businessId: owner, tokenEnc: `${owner}-encrypted`, wabaId: 'waba-b', connectionMode: null },
        };
        if (select.whatsappAccount?.select.businessId) owner = 'business-b';
        return row;
      }) },
      business: { findUnique: jest.fn(async ({ where, select }: any) => {
        if (where.id && where.id !== owner) return null;
        if (select.id) { const result = { id: owner }; owner = 'business-b'; return result; }
        return { whatsappTokenEnc: `${owner}-encrypted`, whatsappWabaId: 'waba-b', whatsappConnectionMode: null };
      }) },
    };
    const encryption = { decrypt: jest.fn().mockReturnValue('business-b-token') };
    const resolver = new WhatsappCredentialResolver(database as any, config, encryption as any);
    const actualPolicy = new WhatsappRecipientPolicyService({
      whatsappRecipientState: { findUnique: jest.fn().mockResolvedValue({ lastInboundAt: new Date(), optedInAt: new Date(), optedOutAt: null }) },
    } as any);
    const actualSender = new WhatsappSenderService(config, redis as any, resolver, undefined, actualPolicy);
    await expect(actualSender.sendMessageRateLimited(ctx.phoneNumberId, to, message, {
      ctx, businessId: 'business-a', purpose: 'proactive',
    })).rejects.toThrow(/business|tenant|belong|credentials/i);
    expect(encryption.decrypt).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    if (newSchema) {
      expect(database.phoneNumber.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        where: { phoneNumberId: ctx.phoneNumberId, whatsappAccount: { businessId: 'business-a' } },
      }));
    }
    expect(database.business.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { whatsappPhoneNumberId: ctx.phoneNumberId, id: 'business-a' },
    }));
  });
});
