-- P13 Shipping: adds the ShipmentStatus enum, the Shipment table, and the
-- Business.shippingEnabled opt-in flag.
--
-- All changes are additive. shippingEnabled defaults to false so existing
-- sellers are unaffected. Shipment.orderId is nullable so shipments can be
-- booked for orders that aren't represented in the Order table (manual books
-- from the dashboard, etc.).

-- CreateEnum
CREATE TYPE "ShipmentStatus" AS ENUM (
    'PENDING',
    'IN_TRANSIT',
    'DELIVERED',
    'EXCEPTION',
    'CANCELLED'
);

-- AlterTable: Business gets the per-tenant shipping opt-in flag.
ALTER TABLE "Business"
    ADD COLUMN "shippingEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable: Shipment (per-label row, provider-agnostic).
CREATE TABLE "Shipment" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "orderId" TEXT,
    "providerId" TEXT NOT NULL,
    "providerShipmentId" TEXT NOT NULL,
    "trackingNumber" TEXT NOT NULL,
    "labelUrl" TEXT NOT NULL,
    "status" "ShipmentStatus" NOT NULL DEFAULT 'PENDING',
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "estimatedDeliveryAt" TIMESTAMP(3),
    "originSnapshot" JSONB NOT NULL,
    "destinationSnapshot" JSONB NOT NULL,
    "itemsSnapshot" JSONB NOT NULL,
    "trackingEvents" JSONB NOT NULL DEFAULT '[]',
    "lastTrackedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Shipment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Shipment_businessId_createdAt_idx" ON "Shipment"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "Shipment_providerId_providerShipmentId_idx" ON "Shipment"("providerId", "providerShipmentId");

-- AddForeignKey
ALTER TABLE "Shipment"
    ADD CONSTRAINT "Shipment_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "Business"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shipment"
    ADD CONSTRAINT "Shipment_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
