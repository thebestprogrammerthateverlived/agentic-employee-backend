import { IsString, Matches, MaxLength, MinLength } from "class-validator";

export class ImportBrandDocDto {
  @IsString()
  @MinLength(10)
  @MaxLength(255)
  @Matches(/^[a-zA-Z0-9_-]+$/)
  fileId!: string;
}
