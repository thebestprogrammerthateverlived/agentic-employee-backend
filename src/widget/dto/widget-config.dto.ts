import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsHexColor,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class UpdateWidgetConfigDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /**
   * Websites allowed to run this seller's widget. Normalised and validated in
   * the service (a full URL, a bare host, or a trailing slash all collapse to
   * the same origin) — this only bounds the size.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  origins?: string[];

  @IsOptional()
  @IsHexColor()
  accentColor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  greeting?: string;
}
