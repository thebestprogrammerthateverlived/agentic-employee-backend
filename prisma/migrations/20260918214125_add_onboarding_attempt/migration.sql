-- CreateTable
CREATE TABLE "OnboardingAttempt" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "esVersion" TEXT NOT NULL,
    "requestedMode" TEXT,
    "wabaId" TEXT,
    "phoneNumberId" TEXT,
    "verifiedMode" TEXT,
    "tokenEnc" TEXT,
    "steps" JSONB NOT NULL DEFAULT '[]',
    "currentStep" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "OnboardingAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OnboardingAttempt_businessId_createdAt_idx" ON "OnboardingAttempt"("businessId", "createdAt");

-- AddForeignKey
ALTER TABLE "OnboardingAttempt" ADD CONSTRAINT "OnboardingAttempt_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
