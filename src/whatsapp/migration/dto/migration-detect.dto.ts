import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class MigrationDetectDto {
  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/, { message: 'wabaId must be a numeric string' })
  wabaId!: string;
}
