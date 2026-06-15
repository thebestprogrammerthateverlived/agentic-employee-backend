import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

// Meta-allowed template name characters: lowercase, digits, underscores. Max
// 512 chars (we hold a stricter 64 for sanity — Meta still accepts it).
//   Source: docs/meta-whatsapp-api-reference.md §7
export const TEMPLATE_NAME_REGEX = /^[a-z0-9_]+$/;

// Verified against Meta WhatsApp Cloud API docs (2026-05-28):
//   developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/template-api
export const TEMPLATE_CATEGORIES = [
  'UTILITY',
  'MARKETING',
  'AUTHENTICATION',
] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export const TEMPLATE_COMPONENT_TYPES = [
  'HEADER',
  'BODY',
  'FOOTER',
  'BUTTONS',
] as const;

export const HEADER_FORMATS = ['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'] as const;

export const BUTTON_TYPES = [
  'QUICK_REPLY',
  'URL',
  'PHONE_NUMBER',
  'COPY_CODE',
] as const;

class ButtonDto {
  @IsIn(BUTTON_TYPES as unknown as string[])
  type!: (typeof BUTTON_TYPES)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(25) // Meta limit for button text
  text!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone_number?: string;
}

export class ComponentDto {
  @IsIn(TEMPLATE_COMPONENT_TYPES as unknown as string[])
  type!: (typeof TEMPLATE_COMPONENT_TYPES)[number];

  @IsOptional()
  @IsIn(HEADER_FORMATS as unknown as string[])
  format?: (typeof HEADER_FORMATS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  text?: string;

  @IsOptional()
  // Example payload for placeholders. Shape varies (header_text / body_text /
  // body_text_named_params); we accept any object and pass through.
  example?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => ButtonDto)
  buttons?: ButtonDto[];
}

export class CreateTemplateDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(TEMPLATE_NAME_REGEX, {
    message:
      'name must contain only lowercase letters, digits, and underscores',
  })
  name!: string;

  @IsIn(TEMPLATE_CATEGORIES as unknown as string[])
  category!: TemplateCategory;

  @IsString()
  @MinLength(2)
  @MaxLength(10)
  language!: string;

  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => ComponentDto)
  components!: ComponentDto[];
}
