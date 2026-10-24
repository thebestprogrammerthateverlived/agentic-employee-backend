import { IsUUID } from 'class-validator';
import { FacebookConnectExchangeDto } from './facebook-connect-exchange.dto';

export class FacebookConnectAuthorizeDto extends FacebookConnectExchangeDto {
  @IsUUID('4')
  clientSessionId!: string;
}
