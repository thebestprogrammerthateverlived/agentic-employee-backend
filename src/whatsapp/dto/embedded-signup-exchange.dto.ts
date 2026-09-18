import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

/**
 * Body for POST /whatsapp/embedded-signup/exchange.
 *
 * `code` is the short-lived (30s) auth code returned by `FB.login` when
 * `response_type: 'code'` is set. `phoneNumberId` and `wabaId` come from the
 * `WA_EMBEDDED_SIGNUP` `FINISH` window-message event. Meta IDs are decimal
 * strings — we constrain length and charset to fail closed on garbage input.
 *
 * For coexistence mode the FINISH event is `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING`
 * and only carries `waba_id` — `phoneNumberId` is resolved server-side from the WABA.
 */
export class EmbeddedSignupExchangeDto {
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  code!: string;

  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/, { message: 'phoneNumberId must be a numeric string' })
  phoneNumberId?: string;

  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/, { message: 'wabaId must be a numeric string' })
  wabaId!: string;

  @IsOptional()
  @IsString()
  @IsIn(['coexistence', 'full_migration'])
  mode?: 'coexistence' | 'full_migration';
}
