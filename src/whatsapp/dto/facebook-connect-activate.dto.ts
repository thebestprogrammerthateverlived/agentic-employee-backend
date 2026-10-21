import { IsIn, IsOptional, IsString } from 'class-validator';
import { FacebookConnectPhoneDto } from './facebook-connect-phone.dto';

export class FacebookConnectActivateDto extends FacebookConnectPhoneDto {
  @IsOptional()
  @IsString()
  @IsIn(['coexistence', 'full_migration'])
  mode?: 'coexistence' | 'full_migration';
}
