import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const BULK_UPDATE_OP_TYPES = [
  'SET_PRICE_PERCENT',
  'SET_PRICE_FIXED',
  'SET_CATEGORY',
  'SET_STOCK',
] as const;
export type BulkUpdateOpType = (typeof BULK_UPDATE_OP_TYPES)[number];

/**
 * One bulk-update op. Validated loosely (each kind only enforces the fields it
 * cares about) so a single payload can mix multiple op types. The service
 * narrows + checks again before applying — same pattern as bulkApply.
 */
export class BulkUpdateOpDto {
  @IsIn(BULK_UPDATE_OP_TYPES, {
    message: `type must be one of: ${BULK_UPDATE_OP_TYPES.join(', ')}`,
  })
  type!: BulkUpdateOpType;

  // SET_PRICE_PERCENT — bounded so a typo can't 100,000× a catalog.
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(1000)
  percent?: number;

  // SET_PRICE_FIXED (Naira; 2-decimal precision)
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount?: number;

  // SET_CATEGORY
  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  // SET_STOCK
  @IsOptional()
  @IsInt()
  @Min(0)
  stockCount?: number;
}

export class BulkUpdateDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsString({ each: true })
  productIds!: string[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => BulkUpdateOpDto)
  ops!: BulkUpdateOpDto[];
}
