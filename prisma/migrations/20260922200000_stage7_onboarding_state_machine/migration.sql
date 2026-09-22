-- Stage 7: Path-aware onboarding state machine
--
-- 1. Safety check: abort if any rows use dead enum values
-- 2. Remove BRAND_SET and INVENTORY_CONNECTED from OnboardingStatus
-- 3. Add WA_CONNECTED to OnboardingStatus
-- 4. Create OnboardingPath enum
-- 5. Add onboardingPath column to Business
-- 6. Backfill onboardingPath from existing data
-- 7. Backfill WA_CONNECTED for businesses that completed ES but had no status written

-- Step 1: Safety check — abort if dead enum values are in use.
-- The app code never writes BRAND_SET or INVENTORY_CONNECTED, but manual
-- onboarding via raw SQL might have. Fail loudly so the operator can remap first.
DO $$ BEGIN
  IF (SELECT count(*) FROM "Business" WHERE "onboardingStatus" IN ('BRAND_SET', 'INVENTORY_CONNECTED')) > 0 THEN
    RAISE EXCEPTION 'Cannot remove enum values: rows still reference BRAND_SET or INVENTORY_CONNECTED. Remap them to a valid status first, then re-run this migration.';
  END IF;
END $$;

-- Step 2-3: Recreate OnboardingStatus without dead values, with WA_CONNECTED added.
-- PostgreSQL cannot remove values from an existing enum, so we rename-create-cast-drop.
ALTER TYPE "OnboardingStatus" RENAME TO "OnboardingStatus_old";

CREATE TYPE "OnboardingStatus" AS ENUM ('REGISTERED', 'WA_VERIFIED', 'WA_CONNECTED', 'LIVE');

ALTER TABLE "Business"
  ALTER COLUMN "onboardingStatus" DROP DEFAULT,
  ALTER COLUMN "onboardingStatus" TYPE "OnboardingStatus"
    USING ("onboardingStatus"::text::"OnboardingStatus"),
  ALTER COLUMN "onboardingStatus" SET DEFAULT 'REGISTERED';

-- OnboardingAttempt does not reference the enum (uses String fields), no cast needed.

DROP TYPE "OnboardingStatus_old";

-- Step 4: Create OnboardingPath enum.
CREATE TYPE "OnboardingPath" AS ENUM ('NEW', 'COEXISTENCE', 'MIGRATION');

-- Step 5: Add onboardingPath column to Business.
ALTER TABLE "Business" ADD COLUMN "onboardingPath" "OnboardingPath" NOT NULL DEFAULT 'NEW';

-- Step 6: Backfill onboardingPath from existing data.
-- Coexistence sellers.
UPDATE "Business"
SET "onboardingPath" = 'COEXISTENCE'
WHERE "whatsappConnectionMode" = 'COEXISTENCE';

-- Migrated sellers (from another BSP).
UPDATE "Business"
SET "onboardingPath" = 'MIGRATION'
WHERE "migratedFromProvider" IS NOT NULL;

-- Step 7: Backfill WA_CONNECTED for businesses that completed Embedded Signup
-- (have a whatsappPhoneNumberId) but are still at WA_VERIFIED because the old
-- code never wrote a status on ES completion. Businesses already at LIVE stay LIVE.
UPDATE "Business"
SET "onboardingStatus" = 'WA_CONNECTED'
WHERE "onboardingStatus" = 'WA_VERIFIED'
  AND "whatsappPhoneNumberId" IS NOT NULL;
