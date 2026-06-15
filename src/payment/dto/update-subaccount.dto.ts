import { IsOptional, IsString, Matches, MinLength } from 'class-validator';

/**
 * Input for PUT /payments/subaccount — change the seller's payout account.
 * Carries the owner's `password` for re-authentication (this mutation moves
 * where money settles, so it's gated on a fresh password check, not just a
 * valid session). Same NUBAN/bank-code shapes as CreateSubaccountDto.
 */
export class UpdateSubaccountDto {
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

  // Re-auth: the owner's current password, verified with bcrypt against the
  // stored hash before the payout account is changed. Presence-only validation —
  // the real check is bcrypt.compare in the service; a length policy here would
  // only risk rejecting a valid existing password.
  @IsString()
  @MinLength(1, { message: 'password is required to confirm this change' })
  password!: string;
}
