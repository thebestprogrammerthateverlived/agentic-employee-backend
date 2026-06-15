import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { CreateSubaccountDto } from './dto/create-subaccount.dto';
import { ResolveAccountDto } from './dto/resolve-account.dto';
import { UpdateSubaccountDto } from './dto/update-subaccount.dto';
import { PaymentAccountService } from './payment-account.service';

@Controller('payments')
@UseGuards(JwtAuthGuard)
export class PaymentController {
  constructor(private readonly account: PaymentAccountService) {}

  @Get('status')
  getStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.account.getStatus(user.businessId);
  }

  @Get('banks')
  getBanks(@Query('country') country?: string) {
    return this.account.getBanks(country ?? 'NG');
  }

  @Post('subaccount')
  @HttpCode(HttpStatus.OK)
  createSubaccount(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateSubaccountDto,
  ) {
    return this.account.createSubaccount(user.businessId, dto);
  }

  // Name-enquiry before saving — confirms the account holder's name. Read-only.
  @Post('subaccount/resolve')
  @HttpCode(HttpStatus.OK)
  resolveAccount(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ResolveAccountDto,
  ) {
    return this.account.resolveAccount(user.businessId, dto);
  }

  // Change the payout account. Password re-auth enforced in the service.
  @Put('subaccount')
  @HttpCode(HttpStatus.OK)
  updateSubaccount(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateSubaccountDto,
  ) {
    return this.account.updateSubaccount(user.businessId, dto);
  }

  @Post('setup-fee/checkout')
  @HttpCode(HttpStatus.OK)
  setupFeeCheckout(@CurrentUser() user: AuthenticatedUser) {
    return this.account.startSetupFeeCheckout(user.businessId);
  }
}
