import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { BrandExtractionService } from './brand-extraction.service';
import { DataDeletionController } from './data-deletion.controller';
import { DataDeletionService } from './data-deletion.service';
import { PhoneNumberService } from './phone-number.service';
import { TenantController } from './tenant.controller';
import { TenantService } from './tenant.service';

@Module({
  imports: [AuthModule],
  controllers: [TenantController, DataDeletionController],
  providers: [TenantService, BrandExtractionService, DataDeletionService, PhoneNumberService],
  exports: [TenantService, DataDeletionService],
})
export class TenantModule {}
