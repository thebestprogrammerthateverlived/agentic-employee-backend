import { IsIn, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class FacebookConnectAccountDto {
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  attemptId!: string;

  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/, { message: 'wabaId must be a numeric string' })
  wabaId!: string;
}

export class FacebookConnectPhoneDto extends FacebookConnectAccountDto {
  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/, { message: 'phoneNumberId must be a numeric string' })
  phoneNumberId!: string;
}

export class FacebookConnectAddPhoneDto extends FacebookConnectAccountDto {
  @IsString()
  @Matches(/^\d{1,4}$/, { message: 'countryCode must contain only the country calling code digits' })
  countryCode!: string;

  @IsString()
  @Matches(/^\d{4,20}$/, { message: 'phoneNumber must contain the local phone number digits without a country code' })
  phoneNumber!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @Matches(/\S/, { message: 'displayName must not be blank' })
  displayName!: string;
}

export class FacebookConnectRequestCodeDto extends FacebookConnectPhoneDto {
  @IsIn(['SMS', 'VOICE'])
  codeMethod!: 'SMS' | 'VOICE';
}

export class FacebookConnectVerifyCodeDto extends FacebookConnectPhoneDto {
  @IsString()
  @Matches(/^\d{4,12}$/, { message: 'code must contain only the verification code digits, without hyphens' })
  code!: string;
}
