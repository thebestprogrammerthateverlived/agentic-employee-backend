import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

const ALLOWED_LANGUAGES = [
  'auto', 'en', 'es', 'fr', 'pt', 'ar', 'de', 'it', 'nl',
  'ha', 'ig', 'yo', 'pcm', 'sw', 'zh', 'ja', 'ko', 'hi', 'ru', 'tr',
] as const;

export class AddPhoneNumberDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  phoneNumberId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  displayPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  displayName?: string;

  @IsOptional()
  @IsString()
  @IsIn(ALLOWED_LANGUAGES, {
    message: `language must be one of: ${ALLOWED_LANGUAGES.join(', ')}`,
  })
  language?: string;

  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;
}
