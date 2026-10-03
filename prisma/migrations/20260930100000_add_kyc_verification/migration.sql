-- KYC / BVN verification fields on Business
ALTER TABLE "Business" ADD COLUMN "bvnVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Business" ADD COLUMN "bvnVerifiedAt" TIMESTAMP(3);
ALTER TABLE "Business" ADD COLUMN "bvnFirstName" TEXT;
ALTER TABLE "Business" ADD COLUMN "bvnLastName" TEXT;
ALTER TABLE "Business" ADD COLUMN "bvnDateOfBirth" TEXT;
ALTER TABLE "Business" ADD COLUMN "kycTier" TEXT NOT NULL DEFAULT 'BASIC';

-- KYC verification attempt tracking
CREATE TABLE "KycVerificationAttempt" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'flutterwave',
    "bvn" TEXT,
    "consentUrl" TEXT,
    "consentRef" TEXT,
    "consentStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "verifiedData" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "KycVerificationAttempt_pkey" PRIMARY KEY ("id")
);

-- Indexes
CREATE INDEX "KycVerificationAttempt_businessId_createdAt_idx" ON "KycVerificationAttempt"("businessId", "createdAt");
CREATE INDEX "KycVerificationAttempt_consentRef_idx" ON "KycVerificationAttempt"("consentRef");

-- Foreign key
ALTER TABLE "KycVerificationAttempt" ADD CONSTRAINT "KycVerificationAttempt_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
