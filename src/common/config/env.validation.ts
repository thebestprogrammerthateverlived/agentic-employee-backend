import { plainToInstance } from 'class-transformer';
import {
  IsBase64,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';

enum Environment {
  Development = 'development',
  Test = 'test',
  Production = 'production',
}

class EnvironmentVariables {
  @IsEnum(Environment)
  NODE_ENV!: Environment;

  @IsInt()
  @Min(1)
  PORT!: number;

  @IsString()
  @MinLength(1)
  DATABASE_URL!: string;

  @IsString()
  @MinLength(1)
  REDIS_URL!: string;

  @IsString()
  @MinLength(32)
  JWT_SECRET!: string;

  @IsString()
  @MinLength(32)
  JWT_REFRESH_SECRET!: string;

  @IsString()
  JWT_ACCESS_TTL!: string;

  @IsString()
  JWT_REFRESH_TTL!: string;

  // Must decode to exactly 32 bytes (AES-256). The service re-checks this on init.
  @IsBase64()
  ENCRYPTION_KEY!: string;

  // ---- Meta / WhatsApp (P2). Optional during scaffold; required at the point
  // of use — the signature guard and verify endpoint throw a clear error if
  // they fire while the corresponding var is missing.
  @IsOptional() @IsString() META_APP_ID?: string;
  @IsOptional() @IsString() @MinLength(20) META_APP_SECRET?: string;
  @IsOptional() @IsString() @MinLength(8) META_VERIFY_TOKEN?: string;
  @IsString() @Matches(/^v\d+\.\d+$/) META_API_VERSION!: string;

  @IsBoolean()
  WHATSAPP_RATE_LIMIT_ENABLED!: boolean;

  // ---- Inbound message batching / debounce (improvement #5).
  @IsInt() @Min(0) AGENT_DEBOUNCE_WINDOW_MS!: number;

  // ---- Per-customer breach escalation (improvement #4).
  @IsInt() @Min(1) AGENT_BREACH_WARN_THRESHOLD!: number;
  @IsInt() @Min(1) AGENT_BREACH_STOP_THRESHOLD!: number;
  @IsInt() @Min(1) AGENT_BREACH_TTL_SECONDS!: number;

  @IsOptional() @IsString() PLATFORM_CONTROL_PHONE_NUMBER_ID?: string;
  @IsOptional() @IsString() PLATFORM_CONTROL_WABA_ID?: string;
  @IsOptional() @IsString() PLATFORM_CONTROL_TOKEN?: string;
  @IsOptional() @IsString() META_PLATFORM_TOKEN?: string;
  @IsOptional() @IsString() PLATFORM_OPERATOR_EMAIL?: string;
  @IsOptional() @IsString() PLATFORM_OPERATOR_PHONE?: string;

  @IsOptional() @IsString() FRONTEND_URL?: string;
  @IsOptional() @IsString() ADMIN_FRONTEND_URL?: string;
  @IsOptional() @IsString() PUBLIC_API_URL?: string;

  @IsOptional() @IsIn(['lax', 'strict', 'none'])
  COOKIE_SAMESITE?: 'lax' | 'strict' | 'none';
  @IsBoolean() COOKIE_SECURE!: boolean;
  @IsOptional() @IsString() COOKIE_DOMAIN?: string;

  // ---- Email (Resend HTTP API). RESEND_API_KEY is optional during scaffold;
  // EmailService throws a clear ServiceUnavailableException at point of use if
  // it's missing. Required in production (see productionRequiredKeys below).
  @IsOptional() @IsString() RESEND_API_KEY?: string;
  @IsOptional() @IsString() EMAIL_FROM?: string;

  // ---- Legacy Gmail SMTP vars — unused after the Resend migration, kept
  // optional so old .env files still validate. Safe to delete once all envs
  // have dropped them.
  @IsOptional() @IsString() EMAIL_SMTP_HOST?: string;
  @IsOptional() @IsInt() @Min(1) EMAIL_SMTP_PORT?: number;
  @IsOptional() @IsBoolean() EMAIL_SMTP_SECURE?: boolean;
  @IsOptional() @IsString() EMAIL_SMTP_USER?: string;
  @IsOptional() @IsString() EMAIL_SMTP_PASS?: string;

  // ---- AWS Bedrock (agent LLM — Claude via the Converse API). Bearer-token
  // auth: AWS_BEARER_TOKEN_BEDROCK is read by the AWS SDK directly; declared
  // here so the production-required check can reference these keys.
  @IsOptional() @IsString() AWS_REGION?: string;
  @IsOptional() @IsString() BEDROCK_MODEL_ID?: string;
  @IsOptional() @IsString() AWS_BEARER_TOKEN_BEDROCK?: string;

  // ---- Legacy Google Gemini (no longer used; kept optional so old .env files
  // don't fail validation). Safe to remove once all envs drop these.
  @IsOptional() @IsString() GOOGLE_API_KEY?: string;
  @IsOptional() @IsString() GEMINI_MODEL?: string;
  @IsOptional() @IsString() GEMINI_FAST_MODEL?: string;

  // ---- Google OAuth (P8 — Google Sheets external inventory). Optional during
  // scaffold; GoogleOAuthService throws ServiceUnavailableException at point of
  // use if missing (same idiom as Meta / Flutterwave vars above).
  @IsOptional() @IsString() GOOGLE_OAUTH_CLIENT_ID?: string;
  @IsOptional() @IsString() GOOGLE_OAUTH_CLIENT_SECRET?: string;
  @IsOptional() @IsString() GOOGLE_OAUTH_REDIRECT_URI?: string;

  // ---- Flutterwave payments (P9). Secrets optional during scaffold; enforced
  // at point of use by FlutterwaveProvider (same pattern as Meta vars above).
  @IsOptional() @IsString() FLUTTERWAVE_SECRET_KEY?: string;
  @IsOptional() @IsString() FLUTTERWAVE_WEBHOOK_HASH?: string;
  @IsInt() @Min(0) PLATFORM_REVENUE_SHARE_PERCENT!: number;
  @IsInt() @Min(0) SETUP_FEE_NGN!: number;
  @IsInt() @Min(0) SETUP_FEE_USD!: number;
  @IsBoolean() SETUP_FEE_WAIVED!: boolean;
  @IsInt() @Min(0) SETUP_FEE_FREE_QUOTA!: number;
  @IsOptional() @IsString() PAYMENT_REDIRECT_URL?: string;

  // ---- Cloudinary (server-side signed upload for inbound WhatsApp media).
  // Optional during scaffold; the WhatsApp webhook falls back to inline data
  // URLs when missing in non-production. CloudinaryService throws at point of
  // use in production if any of these are absent (same idiom as Flutterwave).
  @IsOptional() @IsString() CLOUDINARY_CLOUD_NAME?: string;
  @IsOptional() @IsString() CLOUDINARY_API_KEY?: string;
  @IsOptional() @IsString() CLOUDINARY_API_SECRET?: string;

  // ---- Shipping (P13 — Phase-2 logistics). Secrets optional during scaffold;
  // when missing in non-production the router swaps to MockShippingProvider so
  // local dev runs without live keys.
  @IsOptional() @IsString() TERMINAL_AFRICA_SECRET_KEY?: string;
  @IsOptional() @IsString() TERMINAL_AFRICA_WEBHOOK_SECRET?: string;
  // When true, calls hit the TShip sandbox endpoint instead of live.
  @IsBoolean() TERMINAL_AFRICA_SANDBOX!: boolean;
  @IsOptional() @IsString() EASYSHIP_API_KEY?: string;
  @IsOptional() @IsString() EASYSHIP_WEBHOOK_SECRET?: string;
  @IsBoolean() SHIPPING_DEFAULT_ENABLED!: boolean;
  // Platform markup on quoted shipping rates (percent). 0 = pure pass-through.
  @IsNumber() @Min(0) SHIPPING_MARKUP_PERCENT!: number;

  // Stage 3 — dual-read from WhatsappAccount/PhoneNumber tables. Default false;
  // flip to true after verifying the backfill matches Business.whatsapp* columns.
  @IsBoolean() PHONE_NUMBER_SCHEMA_ENABLED!: boolean;
  @IsBoolean() MIGRATION_ENABLED!: boolean;
  @IsInt() @Min(0) WHATSAPP_ONBOARDING_WEEKLY_LIMIT!: number;

  // ---- Service billing. Prices are in NGN whole numbers. All optional with
  // sensible defaults so existing .env files don't break.
  @IsOptional() @IsInt() @Min(0) AI_ASSISTANT_PRICE_NGN!: number;
  @IsOptional() @IsInt() @Min(0) AI_ASSISTANT_COST_NGN!: number;
  @IsOptional() @IsInt() @Min(0) OUTREACH_PRICE_NGN!: number;
  @IsOptional() @IsInt() @Min(0) OUTREACH_COST_NGN!: number;
  @IsOptional() @IsInt() @Min(0) CATALOG_FREE_PRODUCTS!: number;
  @IsOptional() @IsInt() @Min(1) CATALOG_BLOCK_SIZE!: number;
  @IsOptional() @IsInt() @Min(0) CATALOG_BLOCK_PRICE_NGN!: number;
  @IsOptional() @IsInt() @Min(0) SALES_INSIGHTS_BASE_PRICE_NGN!: number;
  @IsOptional() @IsInt() @Min(1) SALES_INSIGHTS_ORDER_BLOCK!: number;
  @IsOptional() @IsInt() @Min(0) SALES_INSIGHTS_BLOCK_PRICE_NGN!: number;
  @IsOptional() @IsInt() @Min(0) STAFF_SEAT_PRICE_NGN!: number;
  @IsOptional() @IsInt() @Min(0) EXTRA_NUMBER_PRICE_NGN!: number;
  @IsOptional() @IsInt() @Min(1) FREE_WHATSAPP_NUMBERS!: number;
  @IsOptional() @IsInt() @Min(0) ADMIN_REVIEW_THRESHOLD_NGN!: number;
  @IsOptional() @IsInt() @Min(0) MIN_WITHDRAWAL_BALANCE_NGN!: number;

  // Auto-payout after N days of no withdrawals. Optional with default 60.
  @IsOptional() @IsInt() @Min(1) AUTO_PAYOUT_DAYS!: number;
}

export function validateEnv(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const parseBoolean = (value: unknown, fallback: boolean): boolean => {
    if (value === undefined || value === null || value === '') {
      return fallback;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    return String(value).toLowerCase() === 'true';
  };

  // Treat blank/whitespace-only env values as "unset". @IsOptional() only skips
  // null/undefined, so a stray `KEY=` (empty string) in an old .env would
  // otherwise fail @IsInt/@IsBoolean checks instead of falling through.
  const blankToUndefined = (value: unknown): unknown =>
    typeof value === 'string' && value.trim() === '' ? undefined : value;

  const coerced = {
    ...config,
    PORT: config.PORT ? Number(config.PORT) : 3000,
    // Legacy Gmail SMTP vars — unused after the Resend migration. Normalize the
    // blanks left in existing .env files so they don't trip validation.
    EMAIL_SMTP_HOST: blankToUndefined(config.EMAIL_SMTP_HOST),
    EMAIL_SMTP_PORT: config.EMAIL_SMTP_PORT
      ? Number(config.EMAIL_SMTP_PORT)
      : undefined,
    EMAIL_SMTP_SECURE: blankToUndefined(config.EMAIL_SMTP_SECURE) === undefined
      ? undefined
      : parseBoolean(config.EMAIL_SMTP_SECURE, false),
    EMAIL_SMTP_USER: blankToUndefined(config.EMAIL_SMTP_USER),
    EMAIL_SMTP_PASS: blankToUndefined(config.EMAIL_SMTP_PASS),
    META_API_VERSION: config.META_API_VERSION ?? 'v25.0',
    FRONTEND_URL: config.FRONTEND_URL ?? 'http://localhost:3001',
    ADMIN_FRONTEND_URL: blankToUndefined(config.ADMIN_FRONTEND_URL),
    // Falls back to the local dev address. In production this must be the real
    // external API origin or every seller's embed snippet points at localhost.
    PUBLIC_API_URL: (
      (typeof config.PUBLIC_API_URL === 'string' && config.PUBLIC_API_URL.trim()) ||
      `http://localhost:${config.PORT ?? 3000}`
    ).replace(/\/+$/, ''),
    COOKIE_SAMESITE: config.COOKIE_SAMESITE ?? 'lax',
    // Default Secure on in production, off in dev (no HTTPS on localhost).
    COOKIE_SECURE: parseBoolean(
      config.COOKIE_SECURE,
      String(config.NODE_ENV) === 'production',
    ),
    PLATFORM_REVENUE_SHARE_PERCENT: config.PLATFORM_REVENUE_SHARE_PERCENT
      ? Number(config.PLATFORM_REVENUE_SHARE_PERCENT)
      : 5,
    SETUP_FEE_NGN: config.SETUP_FEE_NGN ? Number(config.SETUP_FEE_NGN) : 25000,
    SETUP_FEE_USD: config.SETUP_FEE_USD ? Number(config.SETUP_FEE_USD) : 149,
    SETUP_FEE_WAIVED: parseBoolean(config.SETUP_FEE_WAIVED, false),
    SETUP_FEE_FREE_QUOTA:
      config.SETUP_FEE_FREE_QUOTA !== undefined
        ? Number(config.SETUP_FEE_FREE_QUOTA)
        : 10,
    SHIPPING_DEFAULT_ENABLED: parseBoolean(config.SHIPPING_DEFAULT_ENABLED, false),
    TERMINAL_AFRICA_SANDBOX: parseBoolean(config.TERMINAL_AFRICA_SANDBOX, false),
    SHIPPING_MARKUP_PERCENT: config.SHIPPING_MARKUP_PERCENT
      ? Number(config.SHIPPING_MARKUP_PERCENT)
      : 0,
    PHONE_NUMBER_SCHEMA_ENABLED: parseBoolean(config.PHONE_NUMBER_SCHEMA_ENABLED, false),
    MIGRATION_ENABLED: parseBoolean(config.MIGRATION_ENABLED, false),
    WHATSAPP_ONBOARDING_WEEKLY_LIMIT:
      config.WHATSAPP_ONBOARDING_WEEKLY_LIMIT !== undefined &&
      config.WHATSAPP_ONBOARDING_WEEKLY_LIMIT !== ''
        ? Number(config.WHATSAPP_ONBOARDING_WEEKLY_LIMIT)
        : 0,
    // ---- Service billing defaults (NGN whole numbers).
    AI_ASSISTANT_PRICE_NGN: config.AI_ASSISTANT_PRICE_NGN
      ? Number(config.AI_ASSISTANT_PRICE_NGN) : 100,
    AI_ASSISTANT_COST_NGN: config.AI_ASSISTANT_COST_NGN
      ? Number(config.AI_ASSISTANT_COST_NGN) : 13,
    OUTREACH_PRICE_NGN: config.OUTREACH_PRICE_NGN
      ? Number(config.OUTREACH_PRICE_NGN) : 250,
    OUTREACH_COST_NGN: config.OUTREACH_COST_NGN
      ? Number(config.OUTREACH_COST_NGN) : 100,
    CATALOG_FREE_PRODUCTS: config.CATALOG_FREE_PRODUCTS
      ? Number(config.CATALOG_FREE_PRODUCTS) : 30,
    CATALOG_BLOCK_SIZE: config.CATALOG_BLOCK_SIZE
      ? Number(config.CATALOG_BLOCK_SIZE) : 50,
    CATALOG_BLOCK_PRICE_NGN: config.CATALOG_BLOCK_PRICE_NGN
      ? Number(config.CATALOG_BLOCK_PRICE_NGN) : 2000,
    SALES_INSIGHTS_BASE_PRICE_NGN: config.SALES_INSIGHTS_BASE_PRICE_NGN
      ? Number(config.SALES_INSIGHTS_BASE_PRICE_NGN) : 5000,
    SALES_INSIGHTS_ORDER_BLOCK: config.SALES_INSIGHTS_ORDER_BLOCK
      ? Number(config.SALES_INSIGHTS_ORDER_BLOCK) : 200,
    SALES_INSIGHTS_BLOCK_PRICE_NGN: config.SALES_INSIGHTS_BLOCK_PRICE_NGN
      ? Number(config.SALES_INSIGHTS_BLOCK_PRICE_NGN) : 2000,
    STAFF_SEAT_PRICE_NGN: config.STAFF_SEAT_PRICE_NGN
      ? Number(config.STAFF_SEAT_PRICE_NGN) : 3000,
    EXTRA_NUMBER_PRICE_NGN: config.EXTRA_NUMBER_PRICE_NGN
      ? Number(config.EXTRA_NUMBER_PRICE_NGN) : 1500,
    FREE_WHATSAPP_NUMBERS: config.FREE_WHATSAPP_NUMBERS
      ? Number(config.FREE_WHATSAPP_NUMBERS) : 2,
    ADMIN_REVIEW_THRESHOLD_NGN: config.ADMIN_REVIEW_THRESHOLD_NGN
      ? Number(config.ADMIN_REVIEW_THRESHOLD_NGN) : 50000,
    MIN_WITHDRAWAL_BALANCE_NGN: config.MIN_WITHDRAWAL_BALANCE_NGN
      ? Number(config.MIN_WITHDRAWAL_BALANCE_NGN) : 1000,
    WHATSAPP_RATE_LIMIT_ENABLED: parseBoolean(config.WHATSAPP_RATE_LIMIT_ENABLED, true),
    AGENT_DEBOUNCE_WINDOW_MS: config.AGENT_DEBOUNCE_WINDOW_MS
      ? Number(config.AGENT_DEBOUNCE_WINDOW_MS)
      : 2000,
    AGENT_BREACH_WARN_THRESHOLD: config.AGENT_BREACH_WARN_THRESHOLD
      ? Number(config.AGENT_BREACH_WARN_THRESHOLD)
      : 3,
    AGENT_BREACH_STOP_THRESHOLD: config.AGENT_BREACH_STOP_THRESHOLD
      ? Number(config.AGENT_BREACH_STOP_THRESHOLD)
      : 5,
    AGENT_BREACH_TTL_SECONDS: config.AGENT_BREACH_TTL_SECONDS
      ? Number(config.AGENT_BREACH_TTL_SECONDS)
      : 3600,
    AUTO_PAYOUT_DAYS: config.AUTO_PAYOUT_DAYS
      ? Number(config.AUTO_PAYOUT_DAYS)
      : 60,
  };

  const validated = plainToInstance(EnvironmentVariables, coerced, {
    enableImplicitConversion: false,
  });

  const errors = validateSync(validated, {
    skipMissingProperties: false,
    whitelist: false,
  });

  if (errors.length > 0) {
    const summary = errors
      .map((e) => `  - ${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`)
      .join('\n');
    throw new Error(`Environment validation failed:\n${summary}`);
  }

  // Browsers reject SameSite=None cookies that aren't Secure — catch it at boot.
  if (validated.COOKIE_SAMESITE === 'none' && !validated.COOKIE_SECURE) {
    throw new Error(
      'COOKIE_SAMESITE=none requires COOKIE_SECURE=true (HTTPS). ' +
        'Use SameSite=lax for same-site deployments.',
    );
  }

  // Extra check: ENCRYPTION_KEY must decode to exactly 32 bytes.
  const keyBytes = Buffer.from(validated.ENCRYPTION_KEY, 'base64');
  if (keyBytes.length !== 32) {
    throw new Error(
      `ENCRYPTION_KEY must decode to exactly 32 bytes (got ${keyBytes.length}). ` +
        `Generate with: openssl rand -base64 32`,
    );
  }

  // ---- Production-only required vars.
  // Several keys are @IsOptional() above so the app can boot during local
  // scaffold without every external secret wired up. In production those same
  // gaps would crash the first real request with an opaque "missing config"
  // error; fail fast at boot instead with a clear message.
  if (validated.NODE_ENV === Environment.Production) {
    const productionRequiredKeys: (keyof EnvironmentVariables)[] = [
      // Meta webhook can't validate signatures or echo verify tokens without these.
      'META_APP_ID',
      'META_APP_SECRET',
      'META_VERIFY_TOKEN',
      // Payments — provider falls back to "mock" if these are missing in
      // non-prod, but in prod a missing key would silently break money flows.
      'FLUTTERWAVE_SECRET_KEY',
      'FLUTTERWAVE_WEBHOOK_HASH',
      // AWS Bedrock agent (Claude via the Converse API; bearer-token auth).
      'AWS_REGION',
      'BEDROCK_MODEL_ID',
      'AWS_BEARER_TOKEN_BEDROCK',
      // Email delivery via Resend (onboarding OTP + reset + low-stock + owner
      // alerts + receipts). EMAIL_FROM must be on the verified Resend domain.
      'RESEND_API_KEY',
      'EMAIL_FROM',
      // Prod runs cross-subdomain (api.x.com / app.x.com) so the cookie domain
      // must be explicit. SameSite=none + cross-site needs an explicit domain.
      'COOKIE_DOMAIN',
    ];

    const missing = productionRequiredKeys.filter((key) => {
      const value = validated[key];
      return value === undefined || value === null || value === '';
    });

    if (missing.length > 0) {
      throw new Error(
        `Production environment is missing required variables:\n${missing
          .map((k) => `  - ${k}`)
          .join('\n')}\nSet them in Secret Manager (see backend/DEPLOY.md).`,
      );
    }

    // Cross-subdomain prod = cookies must travel over HTTPS. The CORS origin
    // is also the public app URL; if it's not HTTPS, every authenticated
    // request will fail in production.
    if (!validated.FRONTEND_URL || !/^https:\/\//i.test(validated.FRONTEND_URL)) {
      throw new Error(
        `FRONTEND_URL must be an https:// URL in production (got: ${
          validated.FRONTEND_URL ?? '<unset>'
        }).`,
      );
    }
  }

  return validated;
}
