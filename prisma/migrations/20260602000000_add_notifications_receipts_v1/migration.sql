-- Notifications (P10) + Receipts (PDF) — additive only.
--
-- Notification table is brand new. Business gets:
--   - notificationPrefs JSONB (with conservative defaults; existing rows pick
--     them up via the DEFAULT clause when the JSON is requested).
--   - VAT-registered / vatNumber / businessAddress / receiptFooterNote — all
--     nullable so existing sellers don't need to backfill anything.

-- CreateEnum: NotificationType
CREATE TYPE "NotificationType" AS ENUM (
    'ORDER_PAID',
    'LOW_STOCK',
    'OUT_OF_STOCK',
    'SUPPORT_ESCALATION',
    'HUMAN_TAKEOVER_REQUESTED',
    'REFUND_ESCALATED',
    'SHIPMENT_DELIVERED',
    'RESUME_AGENT_PROMPT'
);

-- CreateEnum: NotificationChannel
CREATE TYPE "NotificationChannel" AS ENUM (
    'EMAIL',
    'WHATSAPP'
);

-- CreateEnum: NotificationStatus
CREATE TYPE "NotificationStatus" AS ENUM (
    'PENDING',
    'SENT',
    'FAILED'
);

-- AlterTable: Business gets per-tenant notification preferences and receipt fields.
ALTER TABLE "Business"
    ADD COLUMN "notificationPrefs" JSONB NOT NULL DEFAULT '{"ORDER_PAID":["EMAIL","WHATSAPP"],"LOW_STOCK":["EMAIL"],"OUT_OF_STOCK":["EMAIL","WHATSAPP"],"SUPPORT_ESCALATION":["EMAIL"],"HUMAN_TAKEOVER_REQUESTED":["EMAIL","WHATSAPP"],"REFUND_ESCALATED":["EMAIL","WHATSAPP"],"SHIPMENT_DELIVERED":["EMAIL"],"RESUME_AGENT_PROMPT":["WHATSAPP"]}',
    ADD COLUMN "vatRegistered"     BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "vatNumber"         TEXT,
    ADD COLUMN "businessAddress"   TEXT,
    ADD COLUMN "receiptFooterNote" TEXT;

-- CreateTable: Notification — append-only audit log of owner alerts.
CREATE TABLE "Notification" (
    "id"                TEXT NOT NULL,
    "businessId"        TEXT NOT NULL,
    "type"              "NotificationType" NOT NULL,
    "channel"           "NotificationChannel" NOT NULL,
    "status"            "NotificationStatus" NOT NULL DEFAULT 'PENDING',
    "subject"           TEXT,
    "body"              TEXT NOT NULL,
    "payload"           JSONB NOT NULL,
    "recipientHint"     TEXT,
    "providerMessageId" TEXT,
    "error"             TEXT,
    "sentAt"            TIMESTAMP(3),
    "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Notification_businessId_type_createdAt_idx" ON "Notification"("businessId", "type", "createdAt");

-- AddForeignKey
ALTER TABLE "Notification"
    ADD CONSTRAINT "Notification_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "Business"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
