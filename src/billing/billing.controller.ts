import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../common/services/prisma.service';
import { ServiceCatalogService } from './services/service-catalog.service';
import { ServiceSubscriptionService } from './services/service-subscription.service';
import { MeteringService } from './services/metering.service';
import { BalanceService } from './services/balance.service';
import { WithdrawalService } from './services/withdrawal.service';
import { LedgerService } from './services/ledger.service';
import { CardService } from './services/card.service';

interface EnableServiceDto {
  phoneNumberId?: string;
}

interface RequestWithdrawalDto {
  amountNgn: number;
  bankName: string;
  bankAccountNumber: string;
  bankAccountName: string;
}

interface SubmitFeedbackDto {
  text: string;
}

interface CardSetupDto {
  consentGrantedAt: string; // ISO date string
}

interface CardCapturedDto {
  flwTransactionId: string;
}

@Controller('tenant/billing')
@UseGuards(JwtAuthGuard)
export class BillingController {
  constructor(
    private readonly catalog: ServiceCatalogService,
    private readonly subscriptions: ServiceSubscriptionService,
    private readonly metering: MeteringService,
    private readonly balance: BalanceService,
    private readonly withdrawals: WithdrawalService,
    private readonly ledger: LedgerService,
    private readonly card: CardService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * GET /tenant/billing/services — returns catalog with enabled status per business
   */
  @Get('services')
  async listServices(@CurrentUser() user: AuthenticatedUser) {
    const allServices = await this.catalog.getAll();
    const enabled = await this.subscriptions.getEnabledServices(user.businessId);
    const enabledKeys = new Set(enabled.map((e: any) => e.serviceKey));

    return allServices.map((svc: any) => ({
      key: svc.key,
      name: svc.name,
      description: svc.description,
      pricingModel: svc.pricingModel,
      unitPriceNgn: svc.unitPriceNgn,
      flatPriceNgn: svc.flatPriceNgn,
      freeAllowance: svc.freeAllowance,
      blockSize: svc.blockSize,
      enabled: enabledKeys.has(svc.key),
      explainer: this.catalog.getExplainer(svc.key),
    }));
  }

  /**
   * POST /tenant/billing/services/:key/enable — enable a service
   * Non-free services require BVN verification
   */
  @Post('services/:key/enable')
  @HttpCode(HttpStatus.OK)
  async enableService(
    @CurrentUser() user: AuthenticatedUser,
    @Param('key') key: string,
    @Body() dto: EnableServiceDto,
  ) {
    // Get service details from catalog
    const allServices = await this.catalog.getAll();
    const service = allServices.find((s: any) => s.key === key);

    if (!service) {
      throw new BadRequestException(`Service ${key} not found in catalog`);
    }

    // BVN verification guard for non-free services
    const isNonFree =
      (service.unitPriceNgn != null && service.unitPriceNgn > 0) ||
      (service.flatPriceNgn != null && service.flatPriceNgn > 0);

    if (isNonFree) {
      const bvnCheck = await this.prisma.business.findUnique({
        where: { id: user.businessId },
        select: { bvnVerified: true },
      });

      if (!bvnCheck?.bvnVerified) {
        throw new ForbiddenException(
          'BVN verification is required before enabling paid services. Please verify your identity first.',
        );
      }
    }

    return this.subscriptions.enable(user.businessId, key, dto.phoneNumberId);
  }

  /**
   * POST /tenant/billing/services/:key/disable — disable a service
   */
  @Post('services/:key/disable')
  @HttpCode(HttpStatus.OK)
  disableService(
    @CurrentUser() user: AuthenticatedUser,
    @Param('key') key: string,
  ) {
    return this.subscriptions.disable(user.businessId, key);
  }

  /**
   * GET /tenant/billing/balance — returns the 4-number balance view
   */
  @Get('balance')
  getBalance(@CurrentUser() user: AuthenticatedUser) {
    return this.balance.getBalance(user.businessId);
  }

  /**
   * GET /tenant/billing/usage — current month usage summary
   */
  @Get('usage')
  getUsage(@CurrentUser() user: AuthenticatedUser) {
    return this.metering.getUsageSummary(user.businessId);
  }

  /**
   * GET /tenant/billing/ledger — statement with optional ?from=&to= query params
   */
  @Get('ledger')
  async getLedger(
    @CurrentUser() user: AuthenticatedUser,
    @Query('from') fromStr?: string,
    @Query('to') toStr?: string,
  ) {
    const from = fromStr ? new Date(fromStr) : undefined;
    const to = toStr ? new Date(toStr) : undefined;
    return this.ledger.getEntries(user.businessId, from, to);
  }

  /**
   * POST /tenant/billing/withdraw — request withdrawal
   */
  @Post('withdraw')
  @HttpCode(HttpStatus.CREATED)
  requestWithdrawal(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RequestWithdrawalDto,
  ) {
    return this.withdrawals.requestWithdrawal(user.businessId, dto.amountNgn, {
      bankName: dto.bankName,
      bankAccountNumber: dto.bankAccountNumber,
      bankAccountName: dto.bankAccountName,
    });
  }

  /**
   * GET /tenant/billing/withdrawals — list own withdrawals
   */
  @Get('withdrawals')
  async listWithdrawals(@CurrentUser() user: AuthenticatedUser) {
    const db = this.prisma as any;
    return db.withdrawalRequest.findMany({
      where: { businessId: user.businessId },
      orderBy: { requestedAt: 'desc' },
    });
  }

  /**
   * POST /tenant/billing/feedback — free text feedback
   */
  @Post('feedback')
  @HttpCode(HttpStatus.CREATED)
  async submitFeedback(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SubmitFeedbackDto,
  ) {
    const db = this.prisma as any;
    return db.serviceFeedback.create({
      data: {
        businessId: user.businessId,
        text: dto.text,
      },
    });
  }

  /**
   * POST /tenant/billing/card/setup — initiate card capture
   * Returns Flutterwave checkout config for frontend
   */
  @Post('card/setup')
  @HttpCode(HttpStatus.OK)
  async setupCard(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CardSetupDto,
  ) {
    const consentGrantedAt = new Date(dto.consentGrantedAt);
    return this.card.initiateCardCapture(user.businessId, consentGrantedAt);
  }

  /**
   * POST /tenant/billing/card/captured — handle successful card capture
   * Frontend calls this after Flutterwave payment completes
   */
  @Post('card/captured')
  @HttpCode(HttpStatus.OK)
  async cardCaptured(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CardCapturedDto,
  ) {
    await this.card.handleCardCaptured(user.businessId, dto.flwTransactionId);
    return { success: true };
  }

  /**
   * DELETE /tenant/billing/card — remove card from account
   */
  @Post('card/remove')
  @HttpCode(HttpStatus.OK)
  async removeCard(@CurrentUser() user: AuthenticatedUser) {
    await this.card.removeCard(user.businessId);
    return { success: true };
  }

  /**
   * GET /tenant/billing/card — get card status
   */
  @Get('card')
  getCard(@CurrentUser() user: AuthenticatedUser) {
    return this.card.getCardStatus(user.businessId);
  }
}
