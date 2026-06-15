-- Close the production TODOs: widen OrderStatus, log status changes, persist
-- the Flutterwave numeric transaction id on Payment, add REFUND_EXECUTED to
-- NotificationType, and update the Business default notification preferences.
--
-- This migration is additive and idempotent (IF NOT EXISTS used wherever
-- supported) so it can be re-run if the previous attempt was halted mid-way.
--
-- Postgres enum-add gotcha (postgresql.org docs, ALTER TYPE):
--   ALTER TYPE ... ADD VALUE cannot be used inside a transaction with other
--   DDL that USES the new enum value. We keep the ADD VALUE statements above
--   the table/index DDL, and since nothing below directly inserts these new
--   values, a single migration file is safe.

-- 1. OrderStatus — widen for the canonical fulfilment sequence (P3 → D3).
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'SHIPPED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'DELIVERED';

-- 2. NotificationType — add REFUND_EXECUTED for the worker-driven customer
-- notification once Flutterwave confirms.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'REFUND_EXECUTED';

-- 3. OrderStatusHistory — append-only state-change log per order. Powers the
-- public + dashboard timeline; notes/changedBy are owner-only and stripped on
-- the public endpoint.
CREATE TABLE IF NOT EXISTS "OrderStatusHistory" (
    "id"        TEXT NOT NULL,
    "orderId"   TEXT NOT NULL,
    "status"    "OrderStatus" NOT NULL,
    "notes"     TEXT,
    "changedBy" TEXT,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderStatusHistory_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "OrderStatusHistory_orderId_changedAt_idx"
    ON "OrderStatusHistory"("orderId", "changedAt");

ALTER TABLE "OrderStatusHistory"
    DROP CONSTRAINT IF EXISTS "OrderStatusHistory_orderId_fkey";
ALTER TABLE "OrderStatusHistory"
    ADD CONSTRAINT "OrderStatusHistory_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4. Payment.flwTransactionId — numeric Flutterwave transaction id, required by
-- POST /transactions/{id}/refund. Persisted on PAID transitions.
ALTER TABLE "Payment"
    ADD COLUMN IF NOT EXISTS "flwTransactionId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Payment_flwTransactionId_key"
    ON "Payment"("flwTransactionId");

-- 5. Business.notificationPrefs default — include REFUND_EXECUTED → [WHATSAPP].
-- Existing rows keep their stored JSON; only new rows pick this default up.
ALTER TABLE "Business" ALTER COLUMN "notificationPrefs" SET DEFAULT
    '{"ORDER_PAID":["EMAIL","WHATSAPP"],"LOW_STOCK":["EMAIL"],"OUT_OF_STOCK":["EMAIL","WHATSAPP"],"SUPPORT_ESCALATION":["EMAIL"],"HUMAN_TAKEOVER_REQUESTED":["EMAIL","WHATSAPP"],"REFUND_ESCALATED":["EMAIL","WHATSAPP"],"SHIPMENT_DELIVERED":["EMAIL"],"RESUME_AGENT_PROMPT":["WHATSAPP"],"REFUND_EXECUTED":["WHATSAPP"]}';
