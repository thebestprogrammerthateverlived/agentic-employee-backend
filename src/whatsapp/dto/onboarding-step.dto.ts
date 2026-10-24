import { Type } from 'class-transformer';
import { IsDefined, IsIn, IsObject, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import type { FacebookSignupCompletion } from '../facebook-connect-session';

export class SignupCompletionDataDto {
  @IsIn(['FINISH', 'FINISH_ONLY_WABA', 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'])
  event!: FacebookSignupCompletion['event'];

  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/)
  wabaId!: string;

  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/)
  phoneNumberId?: string;
}

const hasCompletionFields = (dto: OnboardingStepDto) =>
  dto.attemptId !== undefined || dto.clientSessionId !== undefined || dto.sessionData !== undefined;

export class OnboardingStepDto {
  @ValidateIf(dto => !hasCompletionFields(dto))
  @IsString()
  @IsIn(['SUBMIT', 'PROGRESS', 'CANCEL', 'ERROR', 'FINISH'])
  event?: string;

  @ValidateIf(hasCompletionFields)
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  attemptId?: string;

  @ValidateIf(hasCompletionFields)
  @IsUUID('4')
  clientSessionId?: string;

  @ValidateIf(hasCompletionFields)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => SignupCompletionDataDto)
  sessionData?: SignupCompletionDataDto;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  currentStep!: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  errorMessage?: string | null;
}
