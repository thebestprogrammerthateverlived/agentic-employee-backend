import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

// Mirrors PaymentStatus enum values from prisma/schema.prisma. Keep in sync with
// the union exported on the frontend in `src/lib/orders.ts`.
export const ORDER_STATUS_FILTERS = [
  'PENDING',
  'PAID',
  'FAILED',
  'EXPIRED',
] as const;
export type OrderStatusFilter = (typeof ORDER_STATUS_FILTERS)[number];

export class ListOrdersDto {
  @IsOptional()
  @IsIn(ORDER_STATUS_FILTERS as unknown as string[])
  status?: OrderStatusFilter;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
