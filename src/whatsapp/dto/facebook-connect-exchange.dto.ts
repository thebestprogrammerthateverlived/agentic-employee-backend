import { IsString, MaxLength, MinLength } from 'class-validator';

export class FacebookConnectExchangeDto {
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  code!: string;
}
