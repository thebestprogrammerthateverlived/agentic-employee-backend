CREATE TABLE "WhatsappPhoneAssociation" (
  "businessId" TEXT NOT NULL,
  "phoneNumberId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WhatsappPhoneAssociation_pkey" PRIMARY KEY ("businessId", "phoneNumberId"),
  CONSTRAINT "WhatsappPhoneAssociation_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "WhatsappPhoneAssociation_phoneNumberId_idx" ON "WhatsappPhoneAssociation"("phoneNumberId");
-- Backfill only persisted routing bindings; never infer identity from pending signup attempts.
INSERT INTO "WhatsappPhoneAssociation" ("businessId", "phoneNumberId")
SELECT "id", "whatsappPhoneNumberId" FROM "Business" WHERE "whatsappPhoneNumberId" IS NOT NULL
UNION
SELECT a."businessId", p."phoneNumberId" FROM "PhoneNumber" p JOIN "WhatsappAccount" a ON a."id" = p."whatsappAccountId"
ON CONFLICT DO NOTHING;
