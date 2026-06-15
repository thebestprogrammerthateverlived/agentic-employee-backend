import {
  Body,
  Controller,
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
import { ApproveRefundDto } from './dto/approve-refund.dto';
import { CreateManualRefundDto } from './dto/create-refund.dto';
import { ListRefundsDto } from './dto/list-refunds.dto';
import { RejectRefundDto } from './dto/reject-refund.dto';
import { RefundsService } from './refunds.service';

@Controller('refund-requests')
@UseGuards(JwtAuthGuard)
export class RefundsController {
  constructor(private readonly refunds: RefundsService) {}

  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() dto: ListRefundsDto,
  ) {
    return this.refunds.list(user.businessId, { status: dto.status, limit: dto.limit });
  }

  @Get(':id')
  getOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.refunds.getOne(user.businessId, id);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  async approve(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: ApproveRefundDto,
  ): Promise<{ ok: true }> {
    await this.refunds.approve(id, user.businessId, user.businessId, dto.modifiedAmount);
    return { ok: true };
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  async reject(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: RejectRefundDto,
  ): Promise<{ ok: true }> {
    await this.refunds.reject(id, user.businessId, user.businessId, dto.notes);
    return { ok: true };
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  async createManual(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateManualRefundDto,
  ) {
    return this.refunds.createManualByOwner(
      user.businessId,
      user.businessId,
      dto.orderId,
      dto.type,
      dto.amount,
      dto.notes,
      dto.items,
    );
  }
}
