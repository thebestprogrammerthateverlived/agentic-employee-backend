-- CreateEnum
CREATE TYPE "WhatsappConnectionMode" AS ENUM ('COEXISTENCE', 'FULL_MIGRATION');

-- AlterTable
ALTER TABLE "Business" ADD COLUMN "whatsappConnectionMode" "WhatsappConnectionMode";
