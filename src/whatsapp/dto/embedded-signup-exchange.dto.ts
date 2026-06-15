import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

/**
 * Body for POST /whatsapp/embedded-signup/exchange.
 *
 * `code` is the short-lived (30s) auth code returned by `FB.login` when
 * `response_type: 'code'` is set. `phoneNumberId` and `wabaId` come from the
 * `WA_EMBEDDED_SIGNUP` `FINISH` window-message event. Meta IDs are decimal
 * strings — we constrain length and charset to fail closed on garbage input.
 */
export class EmbeddedSignupExchangeDto {
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  code!: string;

  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/, { message: 'phoneNumberId must be a numeric string' })
  phoneNumberId!: string;

  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/, { message: 'wabaId must be a numeric string' })
  wabaId!: string;
}
