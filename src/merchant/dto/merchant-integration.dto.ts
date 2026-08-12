import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { CAPABILITY_NAMES } from '../capabilities';

const AUTH_TYPES = ['NONE', 'BEARER', 'HEADER', 'BASIC'] as const;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH'] as const;

export class UpsertIntegrationDto {
  /** The merchant's API root. Every mapped path is joined onto this and pinned to its host. */
  @IsUrl({ require_protocol: true, require_tld: false })
  @MaxLength(300)
  baseUrl!: string;

  @IsOptional()
  @IsIn(AUTH_TYPES)
  authType?: (typeof AUTH_TYPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  authHeaderName?: string;

  /**
   * Plaintext on the way in, encrypted at rest, never returned. Omit to leave
   * an existing credential untouched.
   */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  credential?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  readOnly?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(15000)
  timeoutMs?: number;
}

export class UpsertActionDto {
  /** Must be one of the fixed capability names — the rulebook is closed. */
  @IsIn(CAPABILITY_NAMES as string[])
  capability!: string;

  @IsOptional()
  @IsIn(METHODS)
  method?: (typeof METHODS)[number];

  /** Path template joined onto baseUrl, e.g. `/api/products?q={query}`. */
  @IsString()
  @MaxLength(500)
  path!: string;

  @IsOptional()
  @IsObject()
  bodyTemplate?: Record<string, unknown>;

  /** Where the useful part of their response lives, e.g. `data.items`. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  resultPath?: string;

  /** Our field name → their field path. `{"name":"title","price":"variants.0.price"}` */
  @IsOptional()
  @IsObject()
  responseMap?: Record<string, string>;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class TestActionDto {
  @IsIn(CAPABILITY_NAMES as string[])
  capability!: string;

  /** Sample arguments, validated against the capability's own schema. */
  @IsOptional()
  @IsObject()
  args?: Record<string, unknown>;
}
