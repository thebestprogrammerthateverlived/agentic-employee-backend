-- Stage 6: Lifecycle webhooks and reconciliation
-- Additive only — new nullable columns + new enum values.

-- PhoneNumber: add lifecycle tracking columns
ALTER TABLE "PhoneNumber" ADD COLUMN "codeVerificationStatus" TEXT;
ALTER TABLE "PhoneNumber" ADD COLUMN "nameReviewStatus" TEXT;
ALTER TABLE "PhoneNumber" ADD COLUMN "lastReconciledAt" TIMESTAMP(3);
ALTER TABLE "PhoneNumber" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- WhatsappAccount: add review/capability columns
ALTER TABLE "WhatsappAccount" ADD COLUMN "accountReviewStatus" TEXT;
ALTER TABLE "WhatsappAccount" ADD COLUMN "messagingLimitTier" TEXT;
ALTER TABLE "WhatsappAccount" ADD COLUMN "maxDailyConversationPerPhone" INTEGER;
ALTER TABLE "WhatsappAccount" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- NotificationType enum: add Stage 6 values
ALTER TYPE "NotificationType" ADD VALUE 'QUALITY_DEGRADED';
ALTER TYPE "NotificationType" ADD VALUE 'NAME_REJECTED';
ALTER TYPE "NotificationType" ADD VALUE 'ACCOUNT_REVIEW_REJECTED';
ALTER TYPE "NotificationType" ADD VALUE 'CAPABILITY_CHANGED';
ALTER TYPE "NotificationType" ADD VALUE 'RECONCILIATION_ALERT';
