/**
 * Provider-agnostic payment contract.
 *
 * MVP implementation is Flutterwave (African sellers, split payments). Phase 2
 * (§15.2) adds a Stripe Connect implementation for non-African sellers behind
 * this same interface, selected by a ProviderRouter keyed on seller country —
 * so the PaymentService, agent tools, and webhook flow never bind to a vendor.
 *
 * Money note: `amount` is always in MAJOR units (e.g. Naira, NOT kobo).
 * Flutterwave v3 /payments expects major units; sending minor units overcharges
 * 100×. See docs/flutterwave-v3-integration-reference.md §9.
 */

/** DI token so the module can bind a concrete provider to this interface. */
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

export interface CreateSubaccountInput {
  accountBank: string; // bank code, e.g. "044" (Access Bank)
  accountNumber: string; // seller's settlement account (10 digits, NG)
  businessName: string;
  businessMobile: string;
  businessEmail?: string;
  country: string; // ISO-2, e.g. "NG"
  /**
   * Default split for this subaccount. `percentage` => the MAIN (platform)
   * account takes `splitValue` (0.05 = 5%) as commission and the subaccount
   * (seller) receives the remainder. Confirmed against Flutterwave's
   * transaction_charge_type semantics — VERIFY IN SANDBOX before go-live.
   */
  splitType: 'percentage' | 'flat';
  splitValue: number;
}

export interface CreateSubaccountResult {
  /** The `RS_...` id — this is what must go on charges, NOT the numeric id. */
  subaccountId: string;
  /**
   * The NUMERIC subaccount id (FLW `data.id`). This is the `{id}` path param for
   * PUT /v3/subaccounts/{id}; the `RS_...` string is NOT accepted there. Null
   * when running in mock mode.
   */
  numericId: string | null;
  raw: unknown;
}

/**
 * Mutable fields when changing a seller's payout account. The bank/account move
 * together; split terms are re-sent unchanged so FLW doesn't reset them.
 */
export interface UpdateSubaccountInput {
  accountBank: string; // bank code, e.g. "044"
  accountNumber: string; // new settlement account (10 digits, NG)
  businessName: string;
  businessEmail?: string;
  businessMobile?: string;
  splitType: 'percentage' | 'flat';
  splitValue: number;
}

export interface UpdateSubaccountResult {
  /** Echoes the numeric id that was updated. */
  numericId: string;
  raw: unknown;
}

export interface ResolvedAccount {
  /** The name on the bank account, per the provider's name-enquiry. */
  accountName: string;
  raw: unknown;
}

export interface PaymentCustomer {
  email: string;
  name?: string;
  phone?: string;
}

export interface SplitConfig {
  subaccountId: string; // RS_...
  /**
   * `percentage` => platform/main account takes `charge` (0.05 = 5%), seller
   * gets the rest. `flat` => platform takes a flat `charge`, seller gets the
   * rest. `flat_subaccount` => seller gets a flat `charge`, platform the rest.
   */
  chargeType: 'percentage' | 'flat' | 'flat_subaccount';
  charge: number;
}

export interface CreatePaymentLinkInput {
  txRef: string; // our idempotency key
  amount: number; // MAJOR units (Naira)
  currency: string; // e.g. "NGN"
  redirectUrl: string;
  customer: PaymentCustomer;
  title?: string;
  description?: string;
  meta?: Record<string, unknown>;
  /** Omit for a non-split charge (e.g. the platform setup fee → 100% to us). */
  split?: SplitConfig;
}

export interface CreatePaymentLinkResult {
  checkoutUrl: string;
  txRef: string;
  raw: unknown;
}

export interface VerifiedTransaction {
  status: 'successful' | 'failed' | 'pending' | string;
  txRef: string;
  flwRef?: string;
  amount: number; // MAJOR units
  currency: string;
  transactionId: string | number;
  raw: unknown;
}

export interface RefundResult {
  refundId: string;
  status: 'PENDING' | 'COMPLETED' | 'FAILED';
  raw: unknown;
}

export interface PaymentProvider {
  readonly name: string;
  createSubaccount(input: CreateSubaccountInput): Promise<CreateSubaccountResult>;
  /**
   * Change an existing subaccount's payout details. `numericId` is the FLW
   * `data.id` (NOT the `RS_...` string) — it's the path param for
   * PUT /v3/subaccounts/{id}.
   */
  updateSubaccount(
    numericId: string,
    input: UpdateSubaccountInput,
  ): Promise<UpdateSubaccountResult>;
  /**
   * Name-enquiry on a bank account before saving it (POST /v3/accounts/resolve).
   * Returns the account-holder name so the seller can confirm it's theirs.
   * Nigerian banks only on Flutterwave.
   */
  resolveAccount(
    accountNumber: string,
    accountBank: string,
  ): Promise<ResolvedAccount>;
  /**
   * Look up the NUMERIC subaccount id (FLW `data.id`) for a given `RS_...`
   * subaccount via GET /v3/subaccounts/{subaccount_id}. Used to backfill the
   * numeric id for subaccounts created before it was persisted. Returns null
   * when it can't be resolved.
   */
  getSubaccountNumericId(subaccountId: string): Promise<string | null>;
  /** Banks available for payout in a country (powers the seller's account form). */
  listBanks(country: string): Promise<{ code: string; name: string }[]>;
  createPaymentLink(input: CreatePaymentLinkInput): Promise<CreatePaymentLinkResult>;
  /** Server-side re-verify — NEVER trust the webhook body alone. */
  verifyTransaction(transactionId: string | number): Promise<VerifiedTransaction>;
  /** Constant-time check of the provider's webhook signature header. */
  verifyWebhookSignature(signatureHeader: string | undefined): boolean;
  /**
   * Refund a transaction (full or partial). Splits reverse automatically —
   * the seller's subaccount share and the platform's commission both reverse.
   */
  refundTransaction(
    transactionId: string | number,
    amount?: number,
    comments?: string,
  ): Promise<RefundResult>;
}
