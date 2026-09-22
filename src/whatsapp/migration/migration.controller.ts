import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { EmbeddedSignupExchangeDto } from '../dto/embedded-signup-exchange.dto';
import { MigrationDetectDto } from './dto/migration-detect.dto';
import { MigrationStartDto } from './dto/migration-start.dto';
import { MigrationService } from './migration.service';

@Controller('whatsapp/migration')
@UseGuards(JwtAuthGuard)
export class MigrationController {
  constructor(private readonly migration: MigrationService) {}

  @Post('detect')
  detect(
    @CurrentUser('businessId') _businessId: string,
    @Body() dto: MigrationDetectDto,
  ) {
    return this.migration.detectMigrationCase(dto.wabaId);
  }

  @Post('start')
  start(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: MigrationStartDto,
  ) {
    return this.migration.startMigration(businessId, dto);
  }

  @Post(':attemptId/confirm-2sv')
  confirm2sv(
    @CurrentUser('businessId') businessId: string,
    @Param('attemptId') attemptId: string,
  ) {
    return this.migration.confirm2sv(businessId, attemptId);
  }

  @Post(':attemptId/exchange')
  exchange(
    @CurrentUser('businessId') businessId: string,
    @Param('attemptId') attemptId: string,
    @Body() dto: EmbeddedSignupExchangeDto,
  ) {
    return this.migration.completeMigrationExchange(businessId, attemptId, dto);
  }

  @Post(':attemptId/reconcile-templates')
  reconcileTemplates(
    @CurrentUser('businessId') businessId: string,
    @Param('attemptId') attemptId: string,
  ) {
    return this.migration.reconcileTemplates(businessId, attemptId);
  }

  @Post(':attemptId/confirm-billing')
  confirmBilling(
    @CurrentUser('businessId') businessId: string,
    @Param('attemptId') attemptId: string,
  ) {
    return this.migration.confirmBilling(businessId, attemptId);
  }

  @Get('status')
  status(@CurrentUser('businessId') businessId: string) {
    return this.migration.getMigrationStatus(businessId);
  }
}
