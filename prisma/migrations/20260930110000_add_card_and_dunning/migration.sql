-- Card on file fields on Business (Phase 3)
ALTER TABLE "Business" ADD COLUMN "cardTokenEnc" TEXT;
ALTER TABLE "Business" ADD COLUMN "cardLast4" TEXT;
ALTER TABLE "Business" ADD COLUMN "cardBrand" TEXT;
ALTER TABLE "Business" ADD COLUMN "cardExpiryMonth" INTEGER;
ALTER TABLE "Business" ADD COLUMN "cardExpiryYear" INTEGER;
ALTER TABLE "Business" ADD COLUMN "cardConsentGrantedAt" TIMESTAMP(3);
ALTER TABLE "Business" ADD COLUMN "cardFailCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Business" ADD COLUMN "cardLastFailedAt" TIMESTAMP(3);
ALTER TABLE "Business" ADD COLUMN "cardHardDecline" BOOLEAN NOT NULL DEFAULT false;

-- Service pause fields on Business (Phase 4)
ALTER TABLE "Business" ADD COLUMN "servicesPausedAt" TIMESTAMP(3);
ALTER TABLE "Business" ADD COLUMN "servicesPausedReason" TEXT;

-- Dunning attempt tracking (Phase 4)
CREATE TABLE "DunningAttempt" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "amountNgn" INTEGER NOT NULL,
    "attemptNumber" INTEGER NOT NULL DEFAULT 1,
    "declineType" TEXT,
    "flwResponseCode" TEXT,
    "nextRetryAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DunningAttempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DunningAttempt_businessId_createdAt_idx" ON "DunningAttempt"("businessId", "createdAt");
CREATE INDEX "DunningAttempt_nextRetryAt_idx" ON "DunningAttempt"("nextRetryAt");

ALTER TABLE "DunningAttempt" ADD CONSTRAINT "DunningAttempt_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- New notification types for dunning
ALTER TYPE "NotificationType" ADD VALUE 'CARD_CHARGE_FAILED';
ALTER TYPE "NotificationType" ADD VALUE 'CARD_UPDATE_REQUIRED';
ALTER TYPE "NotificationType" ADD VALUE 'SERVICES_DEGRADED';
ALTER TYPE "NotificationType" ADD VALUE 'SERVICES_SUSPENDED';
ALTER TYPE "NotificationType" ADD VALUE 'SERVICES_RESUMED';
