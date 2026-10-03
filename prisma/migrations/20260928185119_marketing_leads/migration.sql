-- CreateTable
CREATE TABLE "MarketingLead" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "businessName" TEXT NOT NULL,
    "refCode" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'landing_popup',
    "howHeardAboutUs" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "firstContactedAt" TIMESTAMP(3),
    "convertedBusinessId" TEXT,

    CONSTRAINT "MarketingLead_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MarketingLead_refCode_key" ON "MarketingLead"("refCode");

-- CreateIndex
CREATE INDEX "MarketingLead_refCode_idx" ON "MarketingLead"("refCode");

-- CreateIndex
CREATE INDEX "MarketingLead_email_idx" ON "MarketingLead"("email");
