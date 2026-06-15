import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class ShippingAddressDto {
  @IsString() @Length(1, 120) name!: string;
  @IsOptional() @IsEmail() email?: string;
  @IsString() @Length(3, 30) phone!: string;
  @IsString() @Length(1, 200) line1!: string;
  @IsOptional() @IsString() @Length(0, 200) line2?: string;
  @IsString() @Length(1, 100) city!: string;
  @IsOptional() @IsString() @Length(0, 100) state?: string;
  @IsOptional() @IsString() @Length(0, 30) postalCode?: string;
  // ISO 3166-1 alpha-2
  @IsString() @Matches(/^[A-Za-z]{2}$/, { message: 'country must be a 2-letter ISO code' }) country!: string;
}

export class ShippingItemDto {
  @IsString() @Length(1, 200) description!: string;
  @IsInt() @Min(1) @Max(1000) quantity!: number;
  @IsNumber() @Min(0.01) @Max(1000) weightKg!: number;
  @IsNumber() @Min(0) @Max(1_000_000) valueUsd!: number;
  @IsOptional() @IsString() @Length(0, 100) sku?: string;
}

export class QuoteRequestDto {
  @ValidateNested() @Type(() => ShippingAddressDto) origin!: ShippingAddressDto;
  @ValidateNested() @Type(() => ShippingAddressDto) destination!: ShippingAddressDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ShippingItemDto)
  items!: ShippingItemDto[];
}

export class CreateShipmentDto extends QuoteRequestDto {
  @IsOptional() @IsString() @Length(1, 200) selectedQuoteProviderId?: string;
  @IsOptional() @IsString() @Length(1, 200) orderId?: string;
}

/**
 * Owner-driven "Arrange pickup" for a paid order (dashboard). The structured
 * destination is collected/confirmed in the dashboard form because Order stores
 * deliveryAddress as free text, and the carrier needs structured fields.
 */
export class ArrangePickupDto {
  @ValidateNested() @Type(() => ShippingAddressDto) destination!: ShippingAddressDto;
}

export class ListShipmentsDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

/**
 * Seller shipping settings — warehouse/pickup address + the per-tenant
 * shippingEnabled toggle. Lives in the shipping module (not tenant/profile) so
 * the shipping feature owns its own surface. All fields optional; send only
 * what changes.
 */
export class UpdateShippingSettingsDto {
  @IsOptional() @IsBoolean() shippingEnabled?: boolean;

  @IsOptional() @IsString() @Length(0, 120) warehouseName?: string;
  @IsOptional() @IsString() @Length(0, 30) warehousePhone?: string;
  @IsOptional() @IsEmail() warehouseEmail?: string;
  @IsOptional() @IsString() @Length(0, 200) warehouseLine1?: string;
  @IsOptional() @IsString() @Length(0, 200) warehouseLine2?: string;
  @IsOptional() @IsString() @Length(0, 100) warehouseCity?: string;
  @IsOptional() @IsString() @Length(0, 100) warehouseState?: string;
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{2}$/, { message: 'warehouseCountry must be a 2-letter ISO code' })
  warehouseCountry?: string;
  @IsOptional() @IsString() @Length(0, 30) warehousePostalCode?: string;
}

/** Set a single product's shipping weight (kg). Routed through the shipping
 *  module because the inventory DTO does not (and should not) carry weight. */
export class SetProductWeightDto {
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(1000)
  weightKg!: number;
}
