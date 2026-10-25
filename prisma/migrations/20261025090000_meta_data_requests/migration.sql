CREATE TABLE "MetaDataRequest" ("id" TEXT NOT NULL PRIMARY KEY, "subjectDigest" TEXT NOT NULL, "requestDigest" TEXT NOT NULL, "requestType" TEXT NOT NULL CHECK ("requestType" IN ('DELETION','DEAUTHORIZATION')), "confirmationCode" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'MANUAL_REVIEW' CHECK ("status" IN ('MANUAL_REVIEW','COMPLETED')), "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "completedAt" TIMESTAMP(3));
CREATE UNIQUE INDEX "MetaDataRequest_confirmationCode_key" ON "MetaDataRequest"("confirmationCode");
CREATE UNIQUE INDEX "MetaDataRequest_requestDigest_requestType_key" ON "MetaDataRequest"("requestDigest", "requestType");
CREATE INDEX "MetaDataRequest_subjectDigest_idx" ON "MetaDataRequest"("subjectDigest");
