import { IsString, MaxLength, MinLength } from 'class-validator';

export class RejectRefundDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  notes!: string;
}
