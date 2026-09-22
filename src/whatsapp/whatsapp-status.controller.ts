import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  WhatsappStatusPayload,
  WhatsappStatusService,
} from './whatsapp-status.service';
import { CoexistenceService } from './coexistence/coexistence.service';

@Controller('whatsapp')
@UseGuards(JwtAuthGuard)
export class WhatsappStatusController {
  constructor(
    private readonly status: WhatsappStatusService,
    private readonly coexistence: CoexistenceService,
  ) {}

  @Get('status')
  getStatus(
    @CurrentUser('businessId') businessId: string,
  ): Promise<WhatsappStatusPayload> {
    return this.status.getStatus(businessId);
  }

  @Get('coexistence-sync')
  async getCoexistenceSync(
    @CurrentUser('businessId') businessId: string,
  ) {
    const sync = await this.coexistence.getActiveSyncForBusiness(businessId);
    if (!sync) return { active: false };
    return {
      active: true,
      contactsDone: sync.contactsSyncDone,
      historyDone: sync.historySyncDone,
      historyDeclined: sync.historyDeclined,
      startedAt: sync.syncStartedAt?.toISOString() ?? null,
      deadlineAt: sync.syncDeadlineAt?.toISOString() ?? null,
    };
  }

  @Post('disconnect')
  @HttpCode(HttpStatus.OK)
  disconnect(
    @CurrentUser('businessId') businessId: string,
  ): Promise<{ success: true }> {
    return this.status.disconnect(businessId);
  }
}
