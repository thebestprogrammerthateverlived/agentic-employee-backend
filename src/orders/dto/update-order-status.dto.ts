import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Dashboard-facing order-status verbs. The Prisma OrderStatus enum is
 * narrower (DRAFT|AWAITING_PAYMENT|PAID|CANCELLED|FULFILLED), so the service
 * maps these as follows:
 *   PROCESSING → PAID       (already-paid, owner has acknowledged)
 *   SHIPPED    → FULFILLED  (single end-state for "money received, item out")
 *   DELIVERED  → FULFILLED
 *   CANCELLED  → CANCELLED
 *
 * Notes are stored on RefundRequest / future order-history; not yet a DB col.
 */
export enum UpdateableOrderStatus {
  PROCESSING = 'PROCESSING',
  SHIPPED = 'SHIPPED',
  DELIVERED = 'DELIVERED',
  CANCELLED = 'CANCELLED',
}

export class UpdateOrderStatusDto {
  @IsEnum(UpdateableOrderStatus)
  status!: UpdateableOrderStatus;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}
