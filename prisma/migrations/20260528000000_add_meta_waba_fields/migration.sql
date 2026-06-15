-- Adds the per-tenant WhatsApp / WABA fields persisted by the Embedded Signup
-- exchange endpoint (POST /whatsapp/embedded-signup/exchange) and read by the
-- status panel (GET /whatsapp/status).
--
-- All columns are nullable and additive — no rewrite of existing rows.

ALTER TABLE "Business"
  ADD COLUMN "whatsappWabaId"       TEXT,
  ADD COLUMN "whatsappDisplayPhone" TEXT,
  ADD COLUMN "whatsappDisplayName"  TEXT,
  ADD COLUMN "whatsappMetaPinHash"  TEXT,
  ADD COLUMN "whatsappConnectedAt"  TIMESTAMP(3);
