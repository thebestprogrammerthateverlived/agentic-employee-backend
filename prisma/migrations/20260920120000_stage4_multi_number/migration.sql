-- Stage 4: Multi-number support
-- Adds phoneNumberId to Conversation for per-number conversation separation,
-- maxPhoneNumbers to WhatsappAccount for cap tracking.

-- 1. Add phoneNumberId to Conversation (nullable — web widget conversations have no number)
ALTER TABLE "Conversation" ADD COLUMN "phoneNumberId" TEXT;

-- 2. Add maxPhoneNumbers to WhatsappAccount (default 2 per Meta's initial cap)
ALTER TABLE "WhatsappAccount" ADD COLUMN "maxPhoneNumbers" INTEGER NOT NULL DEFAULT 2;

-- 3. Backfill: set phoneNumberId on existing WHATSAPP conversations from the
-- business's PhoneNumber row (Stage 3 guaranteed one PhoneNumber per connected business).
-- Falls back to Business.whatsappPhoneNumberId for businesses without a PhoneNumber row.
UPDATE "Conversation" c
SET "phoneNumberId" = COALESCE(
    (SELECT pn."phoneNumberId" FROM "PhoneNumber" pn
     JOIN "WhatsappAccount" wa ON wa."id" = pn."whatsappAccountId"
     WHERE wa."businessId" = c."businessId" AND pn."isPrimary" = true
     LIMIT 1),
    (SELECT b."whatsappPhoneNumberId" FROM "Business" b WHERE b."id" = c."businessId")
)
WHERE c."channel" = 'WHATSAPP' AND c."phoneNumberId" IS NULL;

-- 4. Drop the old unique constraint and add the new one that includes phoneNumberId.
-- Prisma maps this to @@unique([businessId, channel, customerRef, phoneNumberId]).
DROP INDEX "Conversation_businessId_channel_customerRef_key";
CREATE UNIQUE INDEX "Conversation_businessId_channel_customerRef_phoneNumberId_key"
    ON "Conversation"("businessId", "channel", "customerRef", "phoneNumberId");

-- 5. Additional partial unique index for WEB conversations where phoneNumberId IS NULL.
-- PostgreSQL treats NULLs as distinct in standard unique indexes, so without this,
-- two WEB conversations for the same (business, channel, customerRef) would both be
-- allowed. This partial index enforces dedup for the NULL case.
CREATE UNIQUE INDEX "Conversation_businessId_channel_customerRef_null_pnid_key"
    ON "Conversation"("businessId", "channel", "customerRef")
    WHERE "phoneNumberId" IS NULL;

-- 6. Index for per-number conversation lookups
CREATE INDEX "Conversation_phoneNumberId_idx" ON "Conversation"("phoneNumberId");
