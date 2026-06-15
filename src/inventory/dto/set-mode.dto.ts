import { IsIn } from 'class-validator';

export type InventoryModeInput = 'MANAGED' | 'EXTERNAL_GOOGLE_SHEETS';

export class SetInventoryModeDto {
  @IsIn(['MANAGED', 'EXTERNAL_GOOGLE_SHEETS'])
  mode!: InventoryModeInput;
}
