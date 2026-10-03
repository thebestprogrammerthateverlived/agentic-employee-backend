import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';

import { EnvConfig } from '../common/config/env.config';
import {
  CreatePaymentLinkInput,
  CreatePaymentLinkResult,
  CreateSubaccountInput,
  CreateSubaccountResult,
  PaymentProvider,
  ResolvedAccount,
  UpdateSubaccountInput,
  UpdateSubaccountResult,
  VerifiedTransaction,
} from './interfaces/payment-provider.interface';

const FLW_BASE_URL = 'https://api.flutterwave.com/v3';
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Flutterwave v3 client over native `fetch` (no axios, no SDK — see
 * docs/flutterwave-v3-integration-reference.md and the supply-chain rationale
 * in CLAUDE.md). Handles subaccounts, split payment links, and verification.
 *
 * MOCK mode: when FLUTTERWAVE_SECRET_KEY is unset AND not production, calls are
 * stubbed so the app runs locally without live keys. In production a missing
 * key throws at point of use.
 */
@Injectable()
export class FlutterwaveProvider implements PaymentProvider {
  readonly name = 'flutterwave';
  private readonly logger = new Logger(FlutterwaveProvider.name);

  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  private get isMock(): boolean {
    const env = this.config.get('NODE_ENV', { infer: true });
    // Explicit local-test escape hatch: force mock even when a key is present,
    // so the full order→payment-link flow can be exercised without a real
    // Flutterwave subaccount. Never engages in production.
    if (env !== 'production' && process.env.FLUTTERWAVE_FORCE_MOCK === 'true') {
      return true;
    }
    const key = this.config.get('FLUTTERWAVE_SECRET_KEY', { infer: true });
    return !key && env !== 'production';
  }

  private secretKey(): string {
    const key = this.config.get('FLUTTERWAVE_SECRET_KEY', { infer: true });
    if (!key) {
      throw new ServiceUnavailableException(
        'Flutterwave is not configured. Set FLUTTERWAVE_SECRET_KEY.',
      );
    }
    return key;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${FLW_BASE_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.secretKey()}`,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network error';
      this.logger.error(`Flutterwave ${method} ${path} transport failure: ${msg}`);
      throw new ServiceUnavailableException('Payment provider is unreachable.');
    }

    const json = (await res.json().catch(() => ({}))) as {
      status?: string;
      message?: string;
      data?: unknown;
    };

    if (!res.ok || json?.status === 'error') {
      const msg =
        json?.message ?? `Flutterwave ${method} ${path} failed (${res.status})`;
      this.logger.error(`Flutterwave API error: ${msg}`);
      throw new ServiceUnavailableException(`Payment provider error: ${msg}`);
    }

    return json as T;
  }

  async createSubaccount(
    input: CreateSubaccountInput,
  ): Promise<CreateSubaccountResult> {
    if (this.isMock) {
      const subaccountId = `RS_MOCK_${input.accountNumber}`;
      this.logger.warn(`[MOCK] createSubaccount → ${subaccountId}`);
      return { subaccountId, numericId: null, raw: { mock: true } };
    }

    const res = await this.request<{
      data: { subaccount_id: string; id: number };
    }>('POST', '/subaccounts', {
      account_bank: input.accountBank,
      account_number: input.accountNumber,
      business_name: input.businessName,
      business_mobile: input.businessMobile,
      business_email: input.businessEmail,
      country: input.country,
      split_type: input.splitType,
      split_value: input.splitValue,
    });

    return {
      subaccountId: res.data.subaccount_id,
      // FLW returns both ids on create; the numeric one is the PUT path param.
      numericId: res.data.id != null ? String(res.data.id) : null,
      raw: res,
    };
  }

  /**
   * Change a subaccount's payout details.
   *   PUT https://api.flutterwave.com/v3/subaccounts/{id}
   *   { account_bank, account_number, business_name, business_email,
   *     split_type, split_value }
   * `{id}` is the NUMERIC subaccount id (FLW `data.id`), not the `RS_...` string.
   * Verified against https://developer.flutterwave.com/v3.0/reference/update-subaccount.
   *
   * Mock mode echoes the supplied numeric id (parity with the other methods).
   */
  async updateSubaccount(
    numericId: string,
    input: UpdateSubaccountInput,
  ): Promise<UpdateSubaccountResult> {
    if (this.isMock) {
      this.logger.warn(`[MOCK] updateSubaccount ${numericId}`);
      return { numericId, raw: { mock: true } };
    }

    const res = await this.request<{ data: { id?: number } }>(
      'PUT',
      `/subaccounts/${numericId}`,
      {
        account_bank: input.accountBank,
        account_number: input.accountNumber,
        business_name: input.businessName,
        business_email: input.businessEmail,
        business_mobile: input.businessMobile,
        split_type: input.splitType,
        split_value: input.splitValue,
      },
    );

    return {
      numericId: res.data?.id != null ? String(res.data.id) : numericId,
      raw: res,
    };
  }

  /**
   * Name-enquiry on a bank account before saving it.
   *   POST https://api.flutterwave.com/v3/accounts/resolve
   *   { account_number, account_bank } → data.account_name
   * Nigerian banks only. Sandbox test account: 0690000034 / bank 044.
   * Verified against https://developer.flutterwave.com/v3.0/reference/verify-bank-account.
   *
   * Mock mode returns a fixed name so the verify-then-submit flow works locally.
   */
  async resolveAccount(
    accountNumber: string,
    accountBank: string,
  ): Promise<ResolvedAccount> {
    if (this.isMock) {
      this.logger.warn(`[MOCK] resolveAccount ${accountNumber}/${accountBank}`);
      return { accountName: 'TEST ACCOUNT NAME', raw: { mock: true } };
    }

    const res = await this.request<{ data: { account_name: string } }>(
      'POST',
      '/accounts/resolve',
      { account_number: accountNumber, account_bank: accountBank },
    );

    return { accountName: res.data.account_name, raw: res };
  }

  /**
   * Backfill helper: GET /v3/subaccounts/{subaccount_id} → numeric `data.id`.
   * Used when changing a payout account whose numeric id was never persisted
   * (subaccounts created before that column existed). The `{subaccount_id}`
   * path param accepts the `RS_...` string per the FLW fetch-a-subaccount
   * endpoint. Returns null when it can't be resolved.
   *
   * Mock mode synthesises a deterministic numeric id from the RS string so the
   * lazy-backfill branch is exercisable locally.
   */
  async getSubaccountNumericId(subaccountId: string): Promise<string | null> {
    if (this.isMock) {
      this.logger.warn(`[MOCK] getSubaccountNumericId ${subaccountId}`);
      return `mock_num_${subaccountId}`;
    }

    const res = await this.request<{ data?: { id?: number } }>(
      'GET',
      `/subaccounts/${subaccountId}`,
    );
    return res.data?.id != null ? String(res.data.id) : null;
  }

  async listBanks(country: string): Promise<{ code: string; name: string }[]> {
    if (this.isMock) {
      return [
        { code: '044', name: 'Access Bank' },
        { code: '058', name: 'Guaranty Trust Bank' },
        { code: '033', name: 'United Bank for Africa' },
        { code: '057', name: 'Zenith Bank' },
        { code: '50211', name: 'Kuda Microfinance Bank' },
      ];
    }
    const res = await this.request<{
      data: { id: number; code: string; name: string }[];
    }>('GET', `/banks/${country}`);
    return (res.data ?? []).map((b) => ({ code: b.code, name: b.name }));
  }

  async createPaymentLink(
    input: CreatePaymentLinkInput,
  ): Promise<CreatePaymentLinkResult> {
    if (this.isMock) {
      const checkoutUrl = `https://mock.flutterwave.com/pay/${input.txRef}`;
      this.logger.warn(`[MOCK] createPaymentLink → ${checkoutUrl}`);
      return { checkoutUrl, txRef: input.txRef, raw: { mock: true } };
    }

    const payload: Record<string, unknown> = {
      tx_ref: input.txRef,
      amount: input.amount, // MAJOR units (Naira) — do NOT ×100
      currency: input.currency,
      redirect_url: input.redirectUrl,
      customer: {
        email: input.customer.email,
        name: input.customer.name,
        phonenumber: input.customer.phone,
      },
      customizations: {
        title: input.title,
        description: input.description,
      },
      meta: input.meta,
    };

    if (input.split) {
      payload.subaccounts = [
        {
          id: input.split.subaccountId, // RS_... string, not the numeric id
          transaction_charge_type: input.split.chargeType,
          transaction_charge: input.split.charge,
        },
      ];
    }

    const res = await this.request<{ data: { link: string } }>(
      'POST',
      '/payments',
      payload,
    );

    return { checkoutUrl: res.data.link, txRef: input.txRef, raw: res };
  }

  async verifyTransaction(
    transactionId: string | number,
  ): Promise<VerifiedTransaction> {
    if (this.isMock) {
      this.logger.warn(`[MOCK] verifyTransaction ${transactionId} → successful`);
      return {
        status: 'successful',
        txRef: String(transactionId),
        amount: 0,
        currency: 'NGN',
        transactionId,
        raw: { mock: true },
      };
    }

    const res = await this.request<{
      data: {
        id: number;
        tx_ref: string;
        flw_ref?: string;
        amount: number;
        currency: string;
        status: string;
      };
    }>('GET', `/transactions/${transactionId}/verify`);

    const d = res.data;
    return {
      status: d.status,
      txRef: d.tx_ref,
      flwRef: d.flw_ref,
      amount: d.amount,
      currency: d.currency,
      transactionId: d.id,
      raw: res,
    };
  }

  /**
   * Refund a Flutterwave v3 transaction. Verified against the live API docs
   * (https://developer.flutterwave.com/v3.0/reference/transaction-refund and
   * https://developer.flutterwave.com/v3.0/docs/refunds) on 2026-05-29:
   *
   *   POST https://api.flutterwave.com/v3/transactions/{id}/refund
   *   Authorization: Bearer <FLUTTERWAVE_SECRET_KEY>
   *   Content-Type: application/json
   *   { "amount": <optional partial amount>, "comments": "<optional note>" }
   *
   * Split payments: the refund REVERSES the original split — both the seller's
   * subaccount share AND the platform's commission reverse automatically.
   *
   * Mock-mode fallback when FLUTTERWAVE_SECRET_KEY is unset and NODE_ENV !==
   * 'production' (same shape as the other methods here).
   */
  async refundTransaction(
    flwTxId: string | number,
    amount?: number,
    comments?: string,
  ): Promise<{
    refundId: string;
    status: 'PENDING' | 'COMPLETED' | 'FAILED';
    raw: unknown;
  }> {
    if (this.isMock) {
      const refundId = `mock_ref_${flwTxId}`;
      this.logger.warn(`[MOCK] refundTransaction ${flwTxId} → ${refundId}`);
      return { refundId, status: 'COMPLETED', raw: { mock: true } };
    }

    const body: Record<string, unknown> = {};
    if (amount !== undefined) body.amount = amount;
    if (comments) body.comments = comments;

    const res = await this.request<{
      data?: { id?: number | string; status?: string; AmountRefunded?: number };
      message?: string;
    }>('POST', `/transactions/${flwTxId}/refund`, body);

    const raw = res.data ?? {};
    const id = raw.id != null ? String(raw.id) : `flw_ref_${flwTxId}`;
    // Flutterwave returns `status: "completed"` for sandbox/most live calls,
    // but documents 3–15 business days on production. Treat unknowns as PENDING.
    const status = (() => {
      const s = (raw.status ?? '').toString().toLowerCase();
      if (s === 'completed' || s === 'success' || s === 'successful') return 'COMPLETED';
      if (s === 'failed' || s === 'error') return 'FAILED';
      return 'PENDING';
    })() as 'PENDING' | 'COMPLETED' | 'FAILED';

    return { refundId: id, status, raw: res };
  }

  /**
   * Create a Flutterwave transfer (payout).
   *   POST https://api.flutterwave.com/v3/transfers
   *   { account_bank, account_number, amount, narration, reference, currency, debit_currency }
   * Returns { transferId, reference, status, raw }.
   * Verified against https://developer.flutterwave.com/v3.0/reference/create-transfer.
   */
  async createTransfer(input: {
    accountBank: string;
    accountNumber: string;
    amount: number;
    narration: string;
    reference: string;
    currency?: string;
  }): Promise<{ transferId: number; reference: string; status: string; raw: unknown }> {
    if (this.isMock) {
      this.logger.warn(`[MOCK] createTransfer ${input.reference} → transferId=999`);
      return { transferId: 999, reference: input.reference, status: 'NEW', raw: { mock: true } };
    }

    const res = await this.request<{
      data: { id: number; reference: string; status: string };
    }>('POST', '/transfers', {
      account_bank: input.accountBank,
      account_number: input.accountNumber,
      amount: input.amount,
      narration: input.narration,
      currency: input.currency ?? 'NGN',
      reference: input.reference,
      debit_currency: 'NGN',
    });

    return {
      transferId: res.data.id,
      reference: res.data.reference,
      status: res.data.status,
      raw: res,
    };
  }

  /**
   * Charge a tokenized card.
   *   POST https://api.flutterwave.com/v3/tokenized-charges
   *   { token, email, currency, amount, tx_ref, narration }
   * Returns { transactionId, status, raw }.
   * Verified against https://developer.flutterwave.com/v3.0/reference/tokenized-charges.
   */
  async chargeTokenizedCard(input: {
    token: string;
    email: string;
    amount: number;
    currency?: string;
    txRef: string;
    narration?: string;
  }): Promise<{ transactionId: number; status: string; raw: unknown }> {
    if (this.isMock) {
      this.logger.warn(`[MOCK] chargeTokenizedCard ${input.txRef} → transactionId=888`);
      return { transactionId: 888, status: 'successful', raw: { mock: true } };
    }

    const res = await this.request<{
      data: { id: number; status: string };
    }>('POST', '/tokenized-charges', {
      token: input.token,
      email: input.email,
      currency: input.currency ?? 'NGN',
      amount: input.amount,
      tx_ref: input.txRef,
      narration: input.narration,
    });

    return {
      transactionId: res.data.id,
      status: res.data.status,
      raw: res,
    };
  }

  verifyWebhookSignature(signatureHeader: string | undefined): boolean {
    const expected = this.config.get('FLUTTERWAVE_WEBHOOK_HASH', {
      infer: true,
    });

    if (!expected) {
      // No hash configured. Allow locally (mock/scaffold), reject in production.
      const env = this.config.get('NODE_ENV', { infer: true });
      if (env !== 'production') {
        this.logger.warn(
          'FLUTTERWAVE_WEBHOOK_HASH not set — skipping signature check (non-production only)',
        );
        return true;
      }
      return false;
    }

    if (!signatureHeader) {
      return false;
    }

    // verif-hash is a static dashboard secret (not a body HMAC); compare it to
    // our configured hash in constant time.
    const a = Buffer.from(signatureHeader);
    const b = Buffer.from(expected);
    if (a.length !== b.length) {
      return false;
    }
    return timingSafeEqual(a, b);
  }
}
