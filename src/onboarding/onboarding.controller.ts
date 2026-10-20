import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AllowUnverifiedEmail } from '../auth/decorators/allow-unverified-email.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { ConfirmVerificationDto } from './dto/confirm-verification.dto';
import { OnboardingService } from './onboarding.service';

@Controller('onboarding')
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  @Post('verify-phone/start')
  @AllowUnverifiedEmail()
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  startVerification(@CurrentUser() user: AuthenticatedUser) {
    return this.onboarding.startVerification(user.businessId);
  }

  @Post('verify-phone/confirm')
  @AllowUnverifiedEmail()
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  confirmVerification(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ConfirmVerificationDto,
  ) {
    return this.onboarding.confirmVerification(user.businessId, dto.code);
  }
}
