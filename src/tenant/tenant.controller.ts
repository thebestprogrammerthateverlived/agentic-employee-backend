import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AllowUnverifiedEmail } from '../auth/decorators/allow-unverified-email.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { UsageMeteringService } from '../common/services/usage-metering.service';
import { AddPhoneNumberDto } from './dto/add-phone-number.dto';
import { BrandExtractionService } from './brand-extraction.service';
import { BrandDocService } from './brand-doc.service';
import { ImportBrandDocDto } from './dto/import-brand-doc.dto';
import { ExtractTextDto } from './dto/extract-text.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { PhoneNumberService } from './phone-number.service';
import { TenantService } from './tenant.service';

@Controller('tenant')
@UseGuards(JwtAuthGuard)
export class TenantController {
  constructor(
    private readonly tenant: TenantService,
    private readonly brandExtraction: BrandExtractionService,
    private readonly usageMetering: UsageMeteringService,
    private readonly phoneNumbers: PhoneNumberService,
    private readonly brandDocs: BrandDocService,
  ) {}

  @Get('profile')
  @AllowUnverifiedEmail()
  getProfile(@CurrentUser() user: AuthenticatedUser) {
    return this.tenant.getProfile(user.businessId);
  }

  @Get('dashboard-summary')
  getDashboardSummary(@CurrentUser() user: AuthenticatedUser) {
    return this.tenant.getDashboardSummary(user.businessId);
  }

  @Patch('profile')
  @HttpCode(HttpStatus.OK)
  updateProfile(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateProfileDto,
  ) {
    return this.tenant.updateProfile(user.businessId, dto);
  }

  @Get('usage/current-month')
  getCurrentMonthUsage(@CurrentUser() user: AuthenticatedUser) {
    return this.usageMetering.getCurrentMonthCost(user.businessId);
  }

  @Get('usage/monthly')
  getMonthlyUsage(
    @CurrentUser() user: AuthenticatedUser,
    @Query('year') yearStr?: string,
    @Query('month') monthStr?: string,
  ) {
    const now = new Date();
    const year = yearStr ? parseInt(yearStr, 10) : now.getFullYear();
    const month = monthStr ? parseInt(monthStr, 10) : now.getMonth() + 1;
    return this.usageMetering.getMonthlySummary(user.businessId, year, month);
  }

  /**
   * Paste-and-structure: the seller pastes a blob of business info and the AI
   * returns suggested tone/greeting/FAQ/instructions for them to REVIEW and then
   * save via PATCH /tenant/profile. Stateless — nothing is persisted here.
   */
  @Post('brand-doc/extract-text')
  @HttpCode(HttpStatus.OK)
  extractFromText(@Body() dto: ExtractTextDto) {
    return this.brandExtraction.extractFromText(dto.text);
  }

  @Post('brand-doc/import')
  @HttpCode(HttpStatus.OK)
  importBrandDoc(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: ImportBrandDocDto,
  ) {
    return this.brandDocs.extractFromDriveDoc(businessId, dto.fileId);
  }

  @Get('phone-numbers')
  listPhoneNumbers(@CurrentUser() user: AuthenticatedUser) {
    return this.phoneNumbers.listForBusiness(user.businessId);
  }

  @Post('phone-numbers')
  @HttpCode(HttpStatus.CREATED)
  addPhoneNumber(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AddPhoneNumberDto,
  ) {
    return this.phoneNumbers.addNumber(user.businessId, dto);
  }
}
