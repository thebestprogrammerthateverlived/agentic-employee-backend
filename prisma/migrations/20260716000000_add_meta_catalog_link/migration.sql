-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "catalogEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "metaCatalogId" TEXT;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "metaRetailerId" TEXT,
ADD COLUMN     "metaSyncedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Product_businessId_metaRetailerId_key" ON "Product"("businessId", "metaRetailerId");
