-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "warehouseCity" TEXT,
ADD COLUMN     "warehouseCountry" TEXT DEFAULT 'NG',
ADD COLUMN     "warehouseEmail" TEXT,
ADD COLUMN     "warehouseLine1" TEXT,
ADD COLUMN     "warehouseLine2" TEXT,
ADD COLUMN     "warehouseName" TEXT,
ADD COLUMN     "warehousePhone" TEXT,
ADD COLUMN     "warehousePostalCode" TEXT,
ADD COLUMN     "warehouseState" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "shippingAmount" DECIMAL(12,2),
ADD COLUMN     "shippingLabel" TEXT;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "weightKg" DOUBLE PRECISION NOT NULL DEFAULT 0.5;
