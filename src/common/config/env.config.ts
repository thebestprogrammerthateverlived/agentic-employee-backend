export interface EnvConfig {
  NODE_ENV: 'development' | 'test' | 'production';
  PORT: number;

  DATABASE_URL: string;
  REDIS_URL: string;

  JWT_SECRET: string;
  JWT_REFRESH_SECRET: string;
  JWT_ACCESS_TTL: string;
  JWT_REFRESH_TTL: string;

  ENCRYPTION_KEY: string; // base64-encoded 32 bytes for AES-256-GCM

  // Meta / WhatsApp (P2 onward). Required once webhook is exposed; left
  // optional in validation so the app can boot during local scaffolding.
  META_APP_ID?: string;
  META_APP_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  META_API_VERSION: string;

  // Per-tenant WhatsApp send rate limiting (30 msg/min/tenant + 6s pair cooldown).
  // Default true; set to false to bypass (e.g. for replay/test runs).
  WHATSAPP_RATE_LIMIT_ENABLED: boolean;

  // ---- Inbound message batching / debounce (improvement #5).
  // Coalesce rapid consecutive customer messages into ONE agent turn. Each new
  // inbound resets the window; when it elapses with no new message, the buffered
  // text is joined in order and run through the agent once. Default 2000ms.
  AGENT_DEBOUNCE_WINDOW_MS: number;

  // ---- Per-customer prompt-injection breach escalation (improvement #4).
  // After WARN attempts → one final warning; after STOP attempts → silent
  // cooldown + a single SECURITY_ALERT to the owner. Counter TTL in seconds.
  AGENT_BREACH_WARN_THRESHOLD: number;
  AGENT_BREACH_STOP_THRESHOLD: number;
  AGENT_BREACH_TTL_SECONDS: number;

  PLATFORM_CONTROL_PHONE_NUMBER_ID?: string;
  PLATFORM_CONTROL_WABA_ID?: string;
  PLATFORM_CONTROL_TOKEN?: string;
  // Platform-level System User Access Token for cross-WABA API calls (migration
  // intent, WABA solutions query). Needs whatsapp_business_management advanced access.
  META_PLATFORM_TOKEN?: string;
  PLATFORM_OPERATOR_EMAIL?: string;
  PLATFORM_OPERATOR_PHONE?: string;

  FRONTEND_URL: string;
  // Separate super-admin frontend origin (its own subdomain, behind Cloudflare
  // Access). Added to the CORS allowlist so the admin app can call /admin/*.
  ADMIN_FRONTEND_URL?: string;
  // This API's own public address. Unlike FRONTEND_URL it has to be baked into
  // the widget snippet a seller pastes onto their site, so the backend needs to
  // know its own external name — it can't infer it from a request it hasn't
  // received yet. Defaults to the local dev address.
  PUBLIC_API_URL?: string;

  // Auth refresh-token cookie. Deployment-specific:
  //  - same-site (app+api share a domain): SameSite=lax.
  //  - cross-site (different domains): SameSite=none + Secure (HTTPS only).
  COOKIE_SAMESITE: 'lax' | 'strict' | 'none';
  COOKIE_SECURE: boolean;
  COOKIE_DOMAIN?: string;

  // Email delivery via the Resend HTTP API (onboarding OTP, password reset,
  // owner stock alerts, receipts). RESEND_API_KEY authenticates; EMAIL_FROM is
  // the sender on your Resend-verified domain (e.g. "YourBiz <noreply@yourbiz.com>").
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;

  // Legacy Gmail SMTP vars — no longer used (migrated to Resend over HTTPS
  // because SMTP egress is blocked on Cloud Run and many networks). Kept
  // optional so existing .env files don't fail boot.
  EMAIL_SMTP_HOST?: string;
  EMAIL_SMTP_PORT?: number;
  EMAIL_SMTP_SECURE?: boolean;
  EMAIL_SMTP_USER?: string;
  EMAIL_SMTP_PASS?: string;

  // AWS Bedrock (agent LLM — Claude via Converse API, bearer-token auth)
  AWS_REGION?: string;
  BEDROCK_MODEL_ID?: string;
  AWS_BEARER_TOKEN_BEDROCK?: string;

  // Legacy Google Gemini (no longer used)
  GOOGLE_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FAST_MODEL?: string;

  // Google OAuth (P8 — Google Sheets external inventory). Secrets optional
  // during scaffold; GoogleOAuthService throws ServiceUnavailableException at
  // point of use if the var is missing.
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_REDIRECT_URI?: string;

  // Flutterwave payments (P9). Secrets optional during scaffold; the provider
  // throws a clear error at point of use if they're missing.
  FLUTTERWAVE_SECRET_KEY?: string;
  FLUTTERWAVE_WEBHOOK_HASH?: string;
  // Platform revenue share, taken as the main-account commission (percentage)
  // on each split charge. Per-seller override lives in Business.revenueSharePercent.
  PLATFORM_REVENUE_SHARE_PERCENT: number;
  // Setup-fee activation gate. Amounts are config — change anytime. The region
  // (NGN for NG/Africa vs USD otherwise) is chosen from the seller's country.
  SETUP_FEE_NGN: number;
  SETUP_FEE_USD: number;
  SETUP_FEE_WAIVED: boolean; // launch promo: skip the paywall, auto-activate
  // Launch promo: waive the setup fee until this many businesses are activated,
  // then the fee automatically returns for every new signup. 0 disables the
  // quota (fall back to SETUP_FEE_WAIVED only).
  SETUP_FEE_FREE_QUOTA: number;
  // Where Flutterwave redirects the customer after checkout (frontend route).
  PAYMENT_REDIRECT_URL?: string;

  // ---- Cloudinary (server-side signed upload for inbound WhatsApp media).
  // Optional during scaffold; missing config in dev → webhook falls back to a
  // base64 data URL. In production a missing key throws at point of use.
  CLOUDINARY_CLOUD_NAME?: string;
  CLOUDINARY_API_KEY?: string;
  CLOUDINARY_API_SECRET?: string;

  // ---- Shipping (P13 — Phase-2 logistics). Provider keys are optional in
  // non-production; missing in dev → MockShippingProvider takes over via the
  // router. In production a missing key throws at point of use (same idiom as
  // FlutterwaveProvider / Meta vars).
  TERMINAL_AFRICA_SECRET_KEY?: string;
  TERMINAL_AFRICA_WEBHOOK_SECRET?: string;
  // Route TShip calls to the sandbox endpoint instead of live. Defaults false.
  TERMINAL_AFRICA_SANDBOX: boolean;
  EASYSHIP_API_KEY?: string;
  EASYSHIP_WEBHOOK_SECRET?: string;
  SHIPPING_DEFAULT_ENABLED: boolean;
  // Platform markup on quoted shipping rates (percent). 0 = pure pass-through.
  SHIPPING_MARKUP_PERCENT: number;

  // Stage 3 dual-read flag. When true, tenant resolution and credential
  // lookups go through the PhoneNumber + WhatsappAccount tables instead of
  // the Business.whatsapp* columns. Default false — flip after backfill is
  // verified in production.
  PHONE_NUMBER_SCHEMA_ENABLED: boolean;

  // Stage 5 — migration from another BSP. Default false; enable after advanced
  // access for whatsapp_business_management is granted on the Meta App Dashboard.
  MIGRATION_ENABLED: boolean;

  // Optional local protection for weekly WhatsApp onboardings. 0 disables
  // this platform-side cap; Meta continues to enforce its own account limits.
  WHATSAPP_ONBOARDING_WEEKLY_LIMIT: number;

  // ---- Service billing. Prices are in NGN whole numbers.
  AI_ASSISTANT_PRICE_NGN: number;
  AI_ASSISTANT_COST_NGN: number;
  OUTREACH_PRICE_NGN: number;
  OUTREACH_COST_NGN: number;
  CATALOG_FREE_PRODUCTS: number;
  CATALOG_BLOCK_SIZE: number;
  CATALOG_BLOCK_PRICE_NGN: number;
  SALES_INSIGHTS_BASE_PRICE_NGN: number;
  SALES_INSIGHTS_ORDER_BLOCK: number;
  SALES_INSIGHTS_BLOCK_PRICE_NGN: number;
  STAFF_SEAT_PRICE_NGN: number;
  EXTRA_NUMBER_PRICE_NGN: number;
  FREE_WHATSAPP_NUMBERS: number;
  ADMIN_REVIEW_THRESHOLD_NGN: number;
  MIN_WITHDRAWAL_BALANCE_NGN: number;

  // Auto-payout after N days of no withdrawals. Default 60 days.
  AUTO_PAYOUT_DAYS: number;
}
