-- AlterEnum: add OWNER_REPLIED_ON_DEVICE to PauseReason
ALTER TYPE "PauseReason" ADD VALUE 'OWNER_REPLIED_ON_DEVICE';

-- AlterTable: add disconnection tracking fields to Business
ALTER TABLE "Business" ADD COLUMN     "lastDisconnectionReason" TEXT,
ADD COLUMN     "lastDisconnectionInitiatedBy" TEXT,
ADD COLUMN     "lastDisconnectedAt" TIMESTAMP(3);

-- CreateTable: CoexistenceSync
CREATE TABLE "CoexistenceSync" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "contactsSyncRequestId" TEXT,
    "contactsSyncFired" BOOLEAN NOT NULL DEFAULT false,
    "contactsSyncDone" BOOLEAN NOT NULL DEFAULT false,
    "historySyncRequestId" TEXT,
    "historySyncFired" BOOLEAN NOT NULL DEFAULT false,
    "historySyncDone" BOOLEAN NOT NULL DEFAULT false,
    "historyDeclined" BOOLEAN NOT NULL DEFAULT false,
    "historyPhase0Progress" INTEGER NOT NULL DEFAULT 0,
    "historyPhase1Progress" INTEGER NOT NULL DEFAULT 0,
    "historyPhase2Progress" INTEGER NOT NULL DEFAULT 0,
    "syncStartedAt" TIMESTAMP(3),
    "syncDeadlineAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "failedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CoexistenceSync_pkey" PRIMARY KEY ("id")
);

-- CreateTable: BusinessContact
CREATE TABLE "BusinessContact" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "waPhone" TEXT NOT NULL,
    "fullName" TEXT,
    "firstName" TEXT,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "BusinessContact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CoexistenceSync_businessId_idx" ON "CoexistenceSync"("businessId");
CREATE INDEX "CoexistenceSync_phoneNumberId_idx" ON "CoexistenceSync"("phoneNumberId");
CREATE INDEX "BusinessContact_businessId_idx" ON "BusinessContact"("businessId");
CREATE UNIQUE INDEX "BusinessContact_businessId_waPhone_key" ON "BusinessContact"("businessId", "waPhone");

-- AddForeignKey
ALTER TABLE "CoexistenceSync" ADD CONSTRAINT "CoexistenceSync_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BusinessContact" ADD CONSTRAINT "BusinessContact_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
