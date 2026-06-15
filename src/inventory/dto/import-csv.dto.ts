import {
  IsString,
  IsOptional,
  IsNumber,
  IsInt,
  IsUrl,
  Min,
  MinLength,
  MaxLength,
  ArrayMaxSize,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * One parsed CSV row, after the frontend has coerced cells from strings into
 * the right shapes. Mirrors CreateProductDto field-by-field but is intentionally
 * permissive on `stockCount` (defaults to 0 in the service if absent) and
 * tolerates URL-ish strings without TLDs so dev fixtures don't choke validation.
 */
export class ImportCsvRowDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  price!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  stockCount?: number;

  @IsOptional()
  @IsUrl({ require_tld: false })
  imageUrl?: string;
}

export class ImportCsvDto {
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ImportCsvRowDto)
  rows!: ImportCsvRowDto[];
}
