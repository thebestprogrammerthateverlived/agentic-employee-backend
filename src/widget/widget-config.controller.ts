import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post, UseGuards } from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { UpdateWidgetConfigDto } from './dto/widget-config.dto';
import { WidgetConfigService } from './widget-config.service';

/**
 * Seller-facing widget settings. Mounted under `/tenant/*`, NOT `/widget/*`, and
 * that split is deliberate: `/widget/*` runs permissive CORS so any merchant
 * site can reach it, while these routes are ordinary authenticated dashboard
 * calls that must keep the strict same-origin CORS rules. Putting them on the
 * public prefix would silently loosen them.
 */
@Controller('tenant/widget')
@UseGuards(JwtAuthGuard)
export class WidgetConfigController {
  constructor(private readonly config: WidgetConfigService) {}

  @Get()
  get(@CurrentUser() user: AuthenticatedUser) {
    return this.config.get(user.businessId);
  }

  @Patch()
  @HttpCode(HttpStatus.OK)
  update(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpdateWidgetConfigDto) {
    return this.config.update(user.businessId, dto);
  }

  @Post('rotate-key')
  @HttpCode(HttpStatus.OK)
  rotate(@CurrentUser() user: AuthenticatedUser) {
    return this.config.rotateKey(user.businessId);
  }
}
