/*
  Warnings:

  - A unique constraint covering the columns `[setupFeeTxRef]` on the table `Business` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "bankAccountLast4" TEXT,
ADD COLUMN     "bankName" TEXT,
ADD COLUMN     "country" TEXT DEFAULT 'NG',
ADD COLUMN     "setupFeePaidAt" TIMESTAMP(3),
ADD COLUMN     "setupFeeTxRef" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Business_setupFeeTxRef_key" ON "Business"("setupFeeTxRef");
