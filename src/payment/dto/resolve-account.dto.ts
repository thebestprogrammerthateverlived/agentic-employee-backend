import { IsString, Matches } from 'class-validator';

/**
 * Name-enquiry input for POST /payments/subaccount/resolve — confirms the
 * account holder's name before the seller commits to changing their payout
 * account. Same field shapes as CreateSubaccountDto (NG NUBAN).
 */
export class ResolveAccountDto {
  // Flutterwave bank code (e.g. "044" Access, "50211" Kuda) — 3–6 digits.
  @IsString()
  @Matches(/^\d{3,6}$/, { message: 'bankCode must be a 3–6 digit bank code' })
  bankCode!: string;

  // NUBAN account number (Nigeria) — exactly 10 digits.
  @IsString()
  @Matches(/^\d{10}$/, { message: 'accountNumber must be 10 digits' })
  accountNumber!: string;
}
