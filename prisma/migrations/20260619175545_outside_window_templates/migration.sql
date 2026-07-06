-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "eventTemplates" JSONB,
ADD COLUMN     "outsideWindowTemplatesEnabled" BOOLEAN NOT NULL DEFAULT false;
