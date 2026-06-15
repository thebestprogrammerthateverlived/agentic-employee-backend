import {
  IsEmail,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class RegisterDto {
  @IsEmail()
  @MaxLength(255)
  email!: string;

  // 12+ chars to discourage weak passwords; we hash with bcryptjs.
  @IsString()
  @MinLength(12)
  @MaxLength(128)
  password!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(100)
  ownerName!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  businessName!: string;

  // E.164 (+countrycode...). We normalise inbound WhatsApp numbers to this format
  // (see §9 on the "+" handling). Verification is a separate step (P4).
  @IsString()
  @Matches(/^\+\d{8,15}$/, {
    message: 'ownerPhone must be E.164 format starting with + (e.g. +2348012345678)',
  })
  ownerPhone!: string;
}
