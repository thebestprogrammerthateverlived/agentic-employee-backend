-- Stage 5: BSP migration support (MigrationAttempt model + enums)

-- CreateEnum
CREATE TYPE "MigrationCase" AS ENUM ('MPS', 'SHARED_WABA');

-- AlterEnum: add migration notification types
ALTER TYPE "NotificationType" ADD VALUE 'MIGRATION_COMPLETE';
ALTER TYPE "NotificationType" ADD VALUE 'MIGRATION_TEMPLATES_REPORT';

-- AlterTable: add migratedFromProvider to Business
ALTER TABLE "Business" ADD COLUMN "migratedFromProvider" TEXT;

-- CreateTable
CREATE TABLE "MigrationAttempt" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "migrationCase" "MigrationCase" NOT NULL,
    "sourceWabaId" TEXT,
    "sourceProvider" TEXT,
    "migrationIntentId" TEXT,
    "solutionsList" JSONB,
    "twoSvDisabledConfirmedAt" TIMESTAMP(3),
    "billingConfirmedAt" TIMESTAMP(3),
    "onboardingAttemptId" TEXT,
    "templateReport" JSONB,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "MigrationAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MigrationAttempt_businessId_createdAt_idx" ON "MigrationAttempt"("businessId", "createdAt");

-- AddForeignKey
ALTER TABLE "MigrationAttempt" ADD CONSTRAINT "MigrationAttempt_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
