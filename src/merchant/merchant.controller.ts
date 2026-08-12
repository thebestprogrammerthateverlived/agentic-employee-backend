import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import {
  TestActionDto,
  UpsertActionDto,
  UpsertIntegrationDto,
} from './dto/merchant-integration.dto';
import { MerchantIntegrationService } from './merchant-integration.service';

/**
 * Seller-facing wiring of their own website backend to the agent.
 *
 * Mounted under `/tenant/*` alongside the other authenticated dashboard routes —
 * deliberately NOT under `/widget/*`, which runs permissive CORS for merchant
 * pages. These routes hand out and change integration settings; they must keep
 * the strict same-origin rules.
 *
 * `GET /tenant/integration/capabilities` is the rulebook, served to whoever is
 * doing the mapping — the seller's developer, or us doing it on their behalf.
 */
@Controller('tenant/integration')
@UseGuards(JwtAuthGuard)
export class MerchantController {
  constructor(private readonly integration: MerchantIntegrationService) {}

  @Get('capabilities')
  capabilities() {
    return this.integration.listCapabilities();
  }

  @Get()
  get(@CurrentUser() user: AuthenticatedUser) {
    return this.integration.get(user.businessId);
  }

  @Put()
  @HttpCode(HttpStatus.OK)
  upsert(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpsertIntegrationDto) {
    return this.integration.upsert(user.businessId, dto);
  }

  @Put('actions')
  @HttpCode(HttpStatus.OK)
  upsertAction(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpsertActionDto) {
    return this.integration.upsertAction(user.businessId, dto);
  }

  @Delete('actions/:capability')
  @HttpCode(HttpStatus.OK)
  removeAction(@CurrentUser() user: AuthenticatedUser, @Param('capability') capability: string) {
    return this.integration.removeAction(user.businessId, capability);
  }

  /** Prove a mapping works before a customer finds out it doesn't. */
  @Post('test')
  @HttpCode(HttpStatus.OK)
  test(@CurrentUser() user: AuthenticatedUser, @Body() dto: TestActionDto) {
    return this.integration.testAction(user.businessId, dto.capability, dto.args ?? {});
  }

  @Get('logs')
  logs(@CurrentUser() user: AuthenticatedUser, @Query('limit') limit?: string) {
    return this.integration.recentLogs(user.businessId, Number(limit) || 25);
  }
}
