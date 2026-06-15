import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export enum RefundType {
  FULL_REFUND = 'FULL_REFUND',
  PARTIAL_REFUND = 'PARTIAL_REFUND',
  REPLACEMENT = 'REPLACEMENT',
}

/**
 * Per-item refund breakdown (PARTIAL_REFUND only). The owner picks which line
 * items they're refunding; the union of refund amounts must equal `amount`
 * exactly. Stored on RefundRequest.agentProposal.items so the refund executor
 * can audit which items were credited back.
 */
export class RefundItemDto {
  @IsString()
  orderItemId!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  refundAmount!: number;
}

export class CreateManualRefundDto {
  @IsString()
  orderId!: string;

  @IsEnum(RefundType)
  type!: RefundType;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RefundItemDto)
  items?: RefundItemDto[];
}
