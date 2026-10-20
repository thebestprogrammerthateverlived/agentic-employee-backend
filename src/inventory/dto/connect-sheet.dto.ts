import {
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Matches,
  MinLength,
} from 'class-validator';

export class ConnectSheetDto {
  @IsString()
  @MinLength(10)
  @MaxLength(255)
  @Matches(/^[a-zA-Z0-9_-]+$/)
  sheetId!: string;

  // Optional explicit column map: canonical-name → sheet column letter
  // (e.g. `{ name: 'A', price: 'C', stockCount: 'D' }`). When omitted, the
  // adapter auto-detects from the header row on first read.
  @IsOptional()
  @IsObject()
  columnMap?: Record<string, string>;
}
