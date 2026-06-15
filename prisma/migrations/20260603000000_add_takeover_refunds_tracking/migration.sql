-- Owner takeover + refund flow + customer track-order deep link.
--
-- All changes additive / nullable so existing rows continue to work. Sits on
-- top of 20260602000000_add_notifications_receipts_v1 (which already added
-- Notification + receipt fields).
--
-- Buckets:
--   1. Business — `businessType` (refund-policy default) + `refundPolicy` blurb.
--   2. Product  — `refundable` (per-product override).
--   3. Conversation — pause/resume state for owner takeover.
--   4. Message  — `senderRole` (CUSTOMER/AGENT/OWNER_MANUAL/SYSTEM),
--                 `agentRespondedAt`, and `attachments` JSON for image proofs.
--   5. Order    — `publicTrackToken` (unique) + `customerEmail`.
--   6. RefundRequest table.

-- CreateEnum: BusinessType
CREATE TYPE "BusinessType" AS ENUM (
    'PRODUCTS',
    'SERVICES',
    'HYBRID'
);

-- CreateEnum: PauseReason
CREATE TYPE "PauseReason" AS ENUM (
    'HUMAN_REQUEST',
    'REFUND_ESCALATION',
    'OWNER_MANUAL'
);

-- CreateEnum: SenderRole
CREATE TYPE "SenderRole" AS ENUM (
    'CUSTOMER',
    'AGENT',
    'OWNER_MANUAL',
    'SYSTEM'
);

-- CreateEnum: RefundStatus
CREATE TYPE "RefundStatus" AS ENUM (
    'TRIAGING',
    'AWAITING_OWNER',
    'APPROVED',
    'EXECUTED',
    'REJECTED',
    'FAILED'
);

-- AlterTable: Business — refund-policy defaults.
ALTER TABLE "Business"
    ADD COLUMN "businessType"  "BusinessType" NOT NULL DEFAULT 'PRODUCTS',
    ADD COLUMN "refundPolicy"  TEXT;

-- AlterTable: Product — per-product refundable override.
ALTER TABLE "Product"
    ADD COLUMN "refundable" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable: Conversation — owner-takeover pause state.
ALTER TABLE "Conversation"
    ADD COLUMN "agentPaused"        BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "pausedReason"       "PauseReason",
    ADD COLUMN "pausedAt"           TIMESTAMP(3),
    ADD COLUMN "pausedSummary"      TEXT,
    ADD COLUMN "resumeRequestedAt"  TIMESTAMP(3),
    ADD COLUMN "resumeRequestCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "resumeSnoozedUntil" TIMESTAMP(3);

-- AlterTable: Message — sender role + agent response timestamp + attachments.
-- senderRole defaults to CUSTOMER for historical rows (matches the legacy
-- `role` semantics where USER == CUSTOMER). attachments stays empty array.
ALTER TABLE "Message"
    ADD COLUMN "senderRole"       "SenderRole" NOT NULL DEFAULT 'CUSTOMER',
    ADD COLUMN "agentRespondedAt" TIMESTAMP(3),
    ADD COLUMN "attachments"      JSONB NOT NULL DEFAULT '[]';

-- AlterTable: Order — public track token + customer email (for receipt re-send).
ALTER TABLE "Order"
    ADD COLUMN "publicTrackToken" TEXT,
    ADD COLUMN "customerEmail"    TEXT;

CREATE UNIQUE INDEX "Order_publicTrackToken_key" ON "Order"("publicTrackToken");

-- CreateTable: RefundRequest — append-only triage + decision audit row.
CREATE TABLE "RefundRequest" (
    "id"                  TEXT NOT NULL,
    "businessId"          TEXT NOT NULL,
    "orderId"             TEXT NOT NULL,
    "conversationId"      TEXT,
    "status"              "RefundStatus" NOT NULL DEFAULT 'TRIAGING',
    "customerReason"      TEXT NOT NULL,
    "proofImageUrls"      JSONB NOT NULL DEFAULT '[]',
    "agentProposal"       JSONB NOT NULL,
    "ownerDecision"       JSONB,
    "ownerDecidedAt"      TIMESTAMP(3),
    "ownerDecidedBy"      TEXT,
    "flutterwaveRefundId" TEXT,
    "executedAt"          TIMESTAMP(3),
    "createdAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"           TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RefundRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RefundRequest_businessId_status_createdAt_idx"
    ON "RefundRequest"("businessId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "RefundRequest"
    ADD CONSTRAINT "RefundRequest_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "Business"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "RefundRequest"
    ADD CONSTRAINT "RefundRequest_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "RefundRequest"
    ADD CONSTRAINT "RefundRequest_conversationId_fkey"
    FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
