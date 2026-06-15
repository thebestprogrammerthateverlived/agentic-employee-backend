-- CreateTable
CREATE TABLE "UsageLog" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "caller" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "totalTokens" INTEGER NOT NULL,
    "estimatedCostMicros" INTEGER NOT NULL DEFAULT 0,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UsageLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UsageLog_businessId_createdAt_idx" ON "UsageLog"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "UsageLog_businessId_model_createdAt_idx" ON "UsageLog"("businessId", "model", "createdAt");
