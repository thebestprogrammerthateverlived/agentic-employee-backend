-- Merchant backend integration: how a seller's own website API is wired to the
-- agent. Purely additive — three new tables and one enum, no existing table
-- touched, so this is safe on a live database with no backfill.

CREATE TYPE "MerchantAuthType" AS ENUM ('NONE', 'BEARER', 'HEADER', 'BASIC');

CREATE TABLE "MerchantIntegration" (
  "id"                  TEXT NOT NULL,
  "businessId"          TEXT NOT NULL,
  "baseUrl"             TEXT NOT NULL,
  "authType"            "MerchantAuthType" NOT NULL DEFAULT 'NONE',
  "authHeaderName"      TEXT,
  "credentialEnc"       TEXT,
  "enabled"             BOOLEAN NOT NULL DEFAULT false,
  "readOnly"            BOOLEAN NOT NULL DEFAULT true,
  "timeoutMs"           INTEGER NOT NULL DEFAULT 5000,
  "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
  "openedUntil"         TIMESTAMP(3),
  "lastOkAt"            TIMESTAMP(3),
  "lastErrorAt"         TIMESTAMP(3),
  "lastError"           TEXT,
  "createdAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"           TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MerchantIntegration_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MerchantIntegration_businessId_key" ON "MerchantIntegration"("businessId");

ALTER TABLE "MerchantIntegration"
  ADD CONSTRAINT "MerchantIntegration_businessId_fkey"
  FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "MerchantAction" (
  "id"            TEXT NOT NULL,
  "integrationId" TEXT NOT NULL,
  "capability"    TEXT NOT NULL,
  "method"        TEXT NOT NULL DEFAULT 'GET',
  "path"          TEXT NOT NULL,
  "bodyTemplate"  JSONB,
  "resultPath"    TEXT,
  "responseMap"   JSONB,
  "enabled"       BOOLEAN NOT NULL DEFAULT true,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MerchantAction_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MerchantAction_integrationId_capability_key"
  ON "MerchantAction"("integrationId", "capability");

ALTER TABLE "MerchantAction"
  ADD CONSTRAINT "MerchantAction_integrationId_fkey"
  FOREIGN KEY ("integrationId") REFERENCES "MerchantIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "MerchantActionLog" (
  "id"             TEXT NOT NULL,
  "integrationId"  TEXT NOT NULL,
  "capability"     TEXT NOT NULL,
  "conversationId" TEXT,
  "customerRef"    TEXT,
  "args"           JSONB,
  "ok"             BOOLEAN NOT NULL,
  "statusCode"     INTEGER,
  "durationMs"     INTEGER,
  "error"          TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MerchantActionLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MerchantActionLog_integrationId_createdAt_idx"
  ON "MerchantActionLog"("integrationId", "createdAt");

ALTER TABLE "MerchantActionLog"
  ADD CONSTRAINT "MerchantActionLog_integrationId_fkey"
  FOREIGN KEY ("integrationId") REFERENCES "MerchantIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;
