-- Stage 3: PhoneNumber schema refactor (additive only — old columns kept)

-- CreateTable: WhatsappAccount (WABA level)
CREATE TABLE "WhatsappAccount" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "ownerBusinessPortfolioId" TEXT,
    "tokenEnc" TEXT NOT NULL,
    "subscribedAt" TIMESTAMP(3),
    "connectionMode" "WhatsappConnectionMode",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsappAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable: PhoneNumber (per number)
CREATE TABLE "PhoneNumber" (
    "id" TEXT NOT NULL,
    "whatsappAccountId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "displayPhone" TEXT,
    "displayName" TEXT,
    "metaPinHash" TEXT,
    "platformType" TEXT,
    "isOnBizApp" BOOLEAN,
    "qualityRating" TEXT,
    "status" TEXT,
    "throughputLevel" TEXT,
    "language" TEXT NOT NULL DEFAULT 'auto',
    "greeting" TEXT,
    "tone" TEXT,
    "customInstructions" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT true,
    "registeredAt" TIMESTAMP(3),
    "connectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhoneNumber_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsappAccount_wabaId_key" ON "WhatsappAccount"("wabaId");
CREATE INDEX "WhatsappAccount_businessId_idx" ON "WhatsappAccount"("businessId");
CREATE UNIQUE INDEX "PhoneNumber_phoneNumberId_key" ON "PhoneNumber"("phoneNumberId");
CREATE INDEX "PhoneNumber_whatsappAccountId_idx" ON "PhoneNumber"("whatsappAccountId");

-- AddForeignKey
ALTER TABLE "WhatsappAccount" ADD CONSTRAINT "WhatsappAccount_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PhoneNumber" ADD CONSTRAINT "PhoneNumber_whatsappAccountId_fkey" FOREIGN KEY ("whatsappAccountId") REFERENCES "WhatsappAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill: create one WhatsappAccount + one PhoneNumber per connected Business.
-- Only for businesses that have BOTH a WABA ID and an encrypted token (the minimum
-- required to make a Graph API call). gen_random_uuid()::text generates cuid-compatible
-- string IDs.
INSERT INTO "WhatsappAccount" ("id", "businessId", "wabaId", "ownerBusinessPortfolioId", "tokenEnc", "subscribedAt", "connectionMode", "createdAt")
SELECT
    gen_random_uuid()::text,
    b."id",
    b."whatsappWabaId",
    b."whatsappBusinessId",
    b."whatsappTokenEnc",
    b."whatsappConnectedAt",
    b."whatsappConnectionMode",
    COALESCE(b."whatsappConnectedAt", b."createdAt")
FROM "Business" b
WHERE b."whatsappWabaId" IS NOT NULL
  AND b."whatsappTokenEnc" IS NOT NULL;

INSERT INTO "PhoneNumber" ("id", "whatsappAccountId", "phoneNumberId", "displayPhone", "displayName", "metaPinHash", "isPrimary", "connectedAt", "createdAt")
SELECT
    gen_random_uuid()::text,
    wa."id",
    b."whatsappPhoneNumberId",
    b."whatsappDisplayPhone",
    b."whatsappDisplayName",
    b."whatsappMetaPinHash",
    true,
    b."whatsappConnectedAt",
    COALESCE(b."whatsappConnectedAt", b."createdAt")
FROM "Business" b
JOIN "WhatsappAccount" wa ON wa."businessId" = b."id"
WHERE b."whatsappPhoneNumberId" IS NOT NULL;
