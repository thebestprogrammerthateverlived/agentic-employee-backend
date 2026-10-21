import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { GoogleConnectionModule } from '../google/google-connection.module';
import { MetaGraphService } from '../whatsapp/meta-graph.service';
import { BrandDocService } from './brand-doc.service';
import { BrandExtractionService } from './brand-extraction.service';
import { DataDeletionController } from './data-deletion.controller';
import { DataDeletionService } from './data-deletion.service';
import { PhoneNumberService } from './phone-number.service';
import { TenantController } from './tenant.controller';
import { TenantService } from './tenant.service';

@Module({
  imports: [AuthModule, GoogleConnectionModule],
  controllers: [TenantController, DataDeletionController],
  providers: [TenantService, BrandExtractionService, BrandDocService, DataDeletionService, PhoneNumberService, MetaGraphService],
  exports: [TenantService, DataDeletionService],
})
export class TenantModule {}
