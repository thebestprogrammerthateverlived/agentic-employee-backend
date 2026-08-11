import { IsEmail, IsOptional, IsString, MinLength } from 'class-validator';

export class AdminLoginDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(1)
  password!: string;

  // 6-digit authenticator code. Optional in the shape (so we can return a clear
  // "code required" error), but effectively mandatory — login fails without it.
  @IsOptional()
  @IsString()
  code?: string;
}
