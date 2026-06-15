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

/**
 * Dashboard endpoints for the WhatsApp number status panel.
 *
 * `GET /whatsapp/status` powers the panel itself (polled every 30s by the FE).
 * `POST /whatsapp/disconnect` calls Meta to unsubscribe, then clears local
 * credentials. The seller can reconnect via Embedded Signup afterwards.
 *
 * Both routes are JwtAuthGuard-scoped — businessId comes from the JWT, never
 * from the request body.
 */
@Controller('whatsapp')
@UseGuards(JwtAuthGuard)
export class WhatsappStatusController {
  constructor(private readonly status: WhatsappStatusService) {}

  @Get('status')
  getStatus(
    @CurrentUser('businessId') businessId: string,
  ): Promise<WhatsappStatusPayload> {
    return this.status.getStatus(businessId);
  }

  @Post('disconnect')
  @HttpCode(HttpStatus.OK)
  disconnect(
    @CurrentUser('businessId') businessId: string,
  ): Promise<{ success: true }> {
    return this.status.disconnect(businessId);
  }
}
