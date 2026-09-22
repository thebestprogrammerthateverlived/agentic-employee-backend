import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class MigrationStartDto {
  @IsString()
  @MinLength(5)
  @MaxLength(64)
  @Matches(/^\d+$/, { message: 'wabaId must be a numeric string' })
  wabaId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  sourceProvider?: string;
}
