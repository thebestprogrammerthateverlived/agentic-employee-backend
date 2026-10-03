-- CreateEnum
CREATE TYPE "PricingModel" AS ENUM ('PER_USE', 'FLAT_MONTHLY', 'TIERED_MONTHLY');

-- CreateEnum
CREATE TYPE "LedgerEntryType" AS ENUM ('SALE_CREDIT', 'FLW_FEE_DEBIT', 'SERVICE_CHARGE_DEBIT', 'WITHDRAWAL_DEBIT', 'ADJUSTMENT_CREDIT', 'CARD_TOPUP_CREDIT');

-- CreateEnum
CREATE TYPE "WithdrawalStatus" AS ENUM ('PENDING_AUTO', 'PENDING_REVIEW', 'APPROVED', 'COMPLETED', 'REJECTED', 'FAILED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationType" ADD VALUE 'SERVICE_ENABLED';
ALTER TYPE "NotificationType" ADD VALUE 'SERVICE_DISABLED';
ALTER TYPE "NotificationType" ADD VALUE 'SERVICE_BILLED';
ALTER TYPE "NotificationType" ADD VALUE 'PAYOUT_COMPLETED';
ALTER TYPE "NotificationType" ADD VALUE 'AI_ASSISTANT_PAUSED_FOR_DEFICIT';
ALTER TYPE "NotificationType" ADD VALUE 'WITHDRAWAL_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE 'WITHDRAWAL_APPROVED';
ALTER TYPE "NotificationType" ADD VALUE 'WITHDRAWAL_REJECTED';
ALTER TYPE "NotificationType" ADD VALUE 'CONVERSATION_CAP_WARNING';

-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "freeWhatsappNumbers" INTEGER NOT NULL DEFAULT 2;

-- AlterTable
ALTER TABLE "PhoneNumber" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "WhatsappAccount" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- CreateTable
CREATE TABLE "Service" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "pricingModel" "PricingModel" NOT NULL,
    "unitPriceNgn" INTEGER,
    "flatPriceNgn" INTEGER,
    "realCostNgnPerUnit" INTEGER,
    "freeAllowance" INTEGER,
    "blockSize" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Service_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessService" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "phoneNumberId" TEXT,
    "serviceKey" TEXT NOT NULL,
    "enabledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabledAt" TIMESTAMP(3),
    "priceSnapshotNgn" INTEGER NOT NULL,
    "cardTokenEnc" TEXT,

    CONSTRAINT "BusinessService_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceUsageEvent" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "phoneNumberId" TEXT,
    "serviceKey" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "unitPriceNgnSnapshot" INTEGER NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "metadata" JSONB,
    "dedupKey" TEXT,

    CONSTRAINT "ServiceUsageEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "type" "LedgerEntryType" NOT NULL,
    "amountNgn" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "referenceId" TEXT,
    "referenceType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WithdrawalRequest" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "amountNgn" INTEGER NOT NULL,
    "feesNgn" INTEGER NOT NULL DEFAULT 0,
    "netAmountNgn" INTEGER NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'PENDING_AUTO',
    "bankName" TEXT NOT NULL,
    "bankAccountNumber" TEXT NOT NULL,
    "bankAccountName" TEXT NOT NULL,
    "flwTransferId" TEXT,
    "flwTransferRef" TEXT,
    "reviewedByAdminId" TEXT,
    "reviewNote" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "failureReason" TEXT,

    CONSTRAINT "WithdrawalRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceFeedback" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Service_key_key" ON "Service"("key");

-- CreateIndex
CREATE INDEX "BusinessService_businessId_serviceKey_idx" ON "BusinessService"("businessId", "serviceKey");

-- CreateIndex
CREATE UNIQUE INDEX "BusinessService_businessId_serviceKey_phoneNumberId_key" ON "BusinessService"("businessId", "serviceKey", "phoneNumberId");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceUsageEvent_dedupKey_key" ON "ServiceUsageEvent"("dedupKey");

-- CreateIndex
CREATE INDEX "ServiceUsageEvent_businessId_serviceKey_occurredAt_idx" ON "ServiceUsageEvent"("businessId", "serviceKey", "occurredAt");

-- CreateIndex
CREATE INDEX "LedgerEntry_businessId_createdAt_idx" ON "LedgerEntry"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "LedgerEntry_businessId_type_createdAt_idx" ON "LedgerEntry"("businessId", "type", "createdAt");

-- CreateIndex
CREATE INDEX "WithdrawalRequest_businessId_status_idx" ON "WithdrawalRequest"("businessId", "status");

-- CreateIndex
CREATE INDEX "WithdrawalRequest_status_idx" ON "WithdrawalRequest"("status");

-- CreateIndex
CREATE INDEX "ServiceFeedback_businessId_createdAt_idx" ON "ServiceFeedback"("businessId", "createdAt");

-- AddForeignKey
ALTER TABLE "BusinessService" ADD CONSTRAINT "BusinessService_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceUsageEvent" ADD CONSTRAINT "ServiceUsageEvent_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WithdrawalRequest" ADD CONSTRAINT "WithdrawalRequest_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceFeedback" ADD CONSTRAINT "ServiceFeedback_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Enroll existing LIVE businesses into AI_ASSISTANT (price snapshot from default env var)
INSERT INTO "BusinessService" (id, "businessId", "phoneNumberId", "serviceKey", "enabledAt", "priceSnapshotNgn")
SELECT 'bsvc_' || substr(md5(random()::text || id), 1, 20), id, NULL, 'AI_ASSISTANT', now(), 100
FROM "Business"
WHERE "isLive" = true
ON CONFLICT DO NOTHING;
