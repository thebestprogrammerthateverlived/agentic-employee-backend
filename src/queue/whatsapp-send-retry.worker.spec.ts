import { WhatsappSendRetryWorker } from './whatsapp-send-retry.worker';
import { WhatsappPolicyBlockedException } from '../whatsapp/whatsapp-recipient-policy.types';

describe('WhatsApp send retry sender identity', () => {
  let sender: {
    getTenantContext: jest.Mock; getTenantContextForNumber: jest.Mock;
    getControlContext: jest.Mock; sendMessageRateLimited: jest.Mock;
  };
  let worker: WhatsappSendRetryWorker;
  const ctx = { phoneNumberId: 'secondary-sender', token: 'fresh-token' };
  const payload = {
    phoneNumberId: 'secondary-sender', businessId: 'business-a',
    customerPhone: '+2348012345678', message: { type: 'text', body: 'Reply' }, purpose: 'proactive',
  };
  const process = (data: unknown) => (worker as any).process({ id: 'retry-1', data });

  beforeEach(() => {
    sender = {
      getTenantContext: jest.fn().mockResolvedValue({ phoneNumberId: 'primary-sender', token: 'wrong' }),
      getTenantContextForNumber: jest.fn().mockResolvedValue(ctx),
      getControlContext: jest.fn().mockReturnValue(ctx),
      sendMessageRateLimited: jest.fn().mockResolvedValue({ messageId: 'sent' }),
    };
    worker = new WhatsappSendRetryWorker({} as any, sender as any);
  });

  it('resolves fresh credentials for the original number instead of the primary number', async () => {
    await process(payload);
    expect(sender.getTenantContextForNumber).toHaveBeenCalledWith('secondary-sender', 'business-a');
    expect(sender.getTenantContext).not.toHaveBeenCalled();
    expect(sender.sendMessageRateLimited).toHaveBeenCalledWith(
      'secondary-sender', payload.customerPhone, payload.message,
      expect.objectContaining({ ctx, skipRetryEnqueue: true, purpose: 'proactive' }),
    );
  });

  it('fails closed for old jobs with no actual sender identity', async () => {
    await expect(process({ ...payload, phoneNumberId: undefined })).rejects.toThrow(/sender|phoneNumberId/i);
    expect(sender.sendMessageRateLimited).not.toHaveBeenCalled();
    expect(sender.getTenantContext).not.toHaveBeenCalled();
  });

  it('drops old template retries lacking current event authorization instead of trusting former approval', async () => {
      await process({ ...payload, message: { type: 'template', templateName: 'formerly_approved', language: 'en_US' } });
      expect(sender.sendMessageRateLimited).not.toHaveBeenCalled();
      expect(sender.getTenantContextForNumber).not.toHaveBeenCalled();
  });

  it('drops a retry blocked by updated recipient policy', async () => {
    sender.sendMessageRateLimited.mockRejectedValue(new WhatsappPolicyBlockedException('opted_out'));
    await expect(process(payload)).resolves.toBeUndefined();
    expect(sender.sendMessageRateLimited).toHaveBeenCalledTimes(1);
  });

  it('fails closed for tenant jobs with no expected business identity', async () => {
    await expect(process({ ...payload, businessId: undefined })).rejects.toThrow(/business|tenant/i);
    expect(sender.sendMessageRateLimited).not.toHaveBeenCalled();
    expect(sender.getTenantContextForNumber).not.toHaveBeenCalled();
  });
});
