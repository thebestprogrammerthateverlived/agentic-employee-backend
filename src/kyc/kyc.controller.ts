import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { KycService } from './kyc.service';

interface InitiateBvnConsentDto {
  bvn: string;
}

interface ConsentCallbackDto {
  consentRef: string;
}

/**
 * KYC / BVN verification endpoints.
 * BVN verification is required before: withdrawals, card capture, and enabling paid services.
 */
@Controller('kyc')
@UseGuards(JwtAuthGuard)
export class KycController {
  constructor(private readonly kyc: KycService) {}

  /**
   * POST /kyc/bvn/start — Initiate BVN consent flow
   * Returns { consentUrl, attemptId } where consentUrl is the NIBSS portal URL to redirect to
   */
  @Post('bvn/start')
  @HttpCode(HttpStatus.OK)
  async initiateBvnConsent(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: InitiateBvnConsentDto,
  ) {
    return this.kyc.initiateConsent(user.businessId, dto.bvn);
  }

  /**
   * POST /kyc/bvn/callback — Handle consent callback after customer completes NIBSS flow
   * Returns { verified, firstName, lastName }
   */
  @Post('bvn/callback')
  @HttpCode(HttpStatus.OK)
  async handleConsentCallback(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ConsentCallbackDto,
  ) {
    return this.kyc.handleConsentCallback(user.businessId, dto.consentRef);
  }

  /**
   * GET /kyc/status — Get KYC verification status
   * Returns { bvnVerified, bvnVerifiedAt, bvnFirstName, bvnLastName, kycTier, latestAttempt }
   */
  @Get('status')
  async getStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.kyc.getStatus(user.businessId);
  }
}
