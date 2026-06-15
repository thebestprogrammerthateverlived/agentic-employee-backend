import { Controller, Get, Post, UseGuards } from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { WebhookHealthService } from './webhook-health.service';

/**
 * Dashboard endpoints for the WhatsApp webhook config / health page.
 * All endpoints are JWT-guarded and scoped to the caller's businessId.
 */
@Controller('whatsapp/webhook')
@UseGuards(JwtAuthGuard)
export class WebhookHealthController {
  constructor(private readonly health: WebhookHealthService) {}

  @Get('health')
  getHealth(@CurrentUser() user: AuthenticatedUser) {
    return this.health.getHealth(user.businessId);
  }

  /** Subscribe our app to webhooks for this tenant's WABA. */
  @Post('subscribe')
  subscribe(@CurrentUser() user: AuthenticatedUser) {
    return this.health.subscribe(user.businessId);
  }

  /** Self-ping the webhook URL with a valid signature; useful after deploy. */
  @Post('test')
  test(@CurrentUser() user: AuthenticatedUser) {
    return this.health.sendTestEvent(user.businessId);
  }
}
