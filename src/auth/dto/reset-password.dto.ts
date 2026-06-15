import { IsString, MaxLength, MinLength } from 'class-validator';

export class ResetPasswordDto {
  @IsString()
  @MinLength(16)
  @MaxLength(256)
  token!: string;

  // Same policy as registration: 12+ chars, hashed with bcryptjs.
  @IsString()
  @MinLength(12)
  @MaxLength(128)
  password!: string;
}
