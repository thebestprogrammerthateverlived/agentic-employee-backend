import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class OnboardingStepDto {
  @IsString()
  @IsIn(['SUBMIT', 'PROGRESS', 'CANCEL', 'ERROR', 'FINISH'])
  event!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  currentStep!: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  errorMessage?: string | null;
}
