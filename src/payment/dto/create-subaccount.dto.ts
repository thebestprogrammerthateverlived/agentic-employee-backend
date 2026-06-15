import { IsOptional, IsString, Matches } from 'class-validator';

export class CreateSubaccountDto {
  // Flutterwave bank code (e.g. "044" Access, "50211" Kuda) — 3–6 digits.
  @IsString()
  @Matches(/^\d{3,6}$/, { message: 'bankCode must be a 3–6 digit bank code' })
  bankCode!: string;

  // NUBAN account number (Nigeria) — exactly 10 digits.
  @IsString()
  @Matches(/^\d{10}$/, { message: 'accountNumber must be 10 digits' })
  accountNumber!: string;

  @IsOptional()
  @IsString()
  businessMobile?: string;
}
