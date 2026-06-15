import { IsNumber, IsOptional, Min } from 'class-validator';

export class ApproveRefundDto {
  /** Optional partial-refund override; defaults to the proposal's amount. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  modifiedAmount?: number;
}
