import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

const STATUSES = [
  'TRIAGING',
  'AWAITING_OWNER',
  'APPROVED',
  'EXECUTED',
  'REJECTED',
  'FAILED',
] as const;

export type RefundStatusFilter = (typeof STATUSES)[number];

export class ListRefundsDto {
  @IsOptional()
  @IsIn(STATUSES as unknown as string[])
  status?: RefundStatusFilter;

  @IsOptional()
  @Transform(({ value }) => (value ? Number(value) : undefined))
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
