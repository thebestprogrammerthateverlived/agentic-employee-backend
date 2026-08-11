-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'ORDER_FOLLOWUP';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "followUpNotifiedAt" TIMESTAMP(3);
