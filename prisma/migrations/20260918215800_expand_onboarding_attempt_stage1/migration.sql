-- AlterTable
ALTER TABLE "OnboardingAttempt" ADD COLUMN     "esCompletedAt" TIMESTAMP(3),
ADD COLUMN     "exchangeSteps" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "isOnBizApp" BOOLEAN,
ADD COLUMN     "pinHash" TEXT,
ADD COLUMN     "platformType" TEXT;
