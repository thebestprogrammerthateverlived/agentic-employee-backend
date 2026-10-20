import { Module } from '@nestjs/common';

import { GoogleConnectionModule } from '../google/google-connection.module';
import { GoogleSheetsInventorySource } from './google-sheets-inventory.source';
import { InventoryConnectController } from './inventory-connect.controller';
import { InventoryController } from './inventory.controller';
import { InventoryService } from './inventory.service';
import { InventorySourceRouter } from './inventory-source.router';
import { ManagedInventorySource } from './managed-inventory.source';
import { INVENTORY_SOURCE } from './interfaces/inventory-source.interface';

@Module({
  imports: [GoogleConnectionModule],
  controllers: [InventoryController, InventoryConnectController],
  providers: [
    InventoryService,
    ManagedInventorySource,
    GoogleSheetsInventorySource,
    InventorySourceRouter,
    {
      // Every consumer that injects INVENTORY_SOURCE now gets the per-business
      // router, which delegates to ManagedInventorySource or
      // GoogleSheetsInventorySource based on `Business.inventoryMode`.
      provide: INVENTORY_SOURCE,
      useExisting: InventorySourceRouter,
    },
  ],
  // ManagedInventorySource is still exported because AgentGraphService injects
  // it directly (P5). Phase 2 should migrate the agent to @Inject(INVENTORY_SOURCE)
  // so external-sheet sellers also get tool calls routed correctly.
  exports: [
    InventoryService,
    ManagedInventorySource,
    GoogleSheetsInventorySource,
    INVENTORY_SOURCE,
  ],
})
export class InventoryModule {}
