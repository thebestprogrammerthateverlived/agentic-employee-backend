import { Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { CatalogSyncService } from './catalog-sync.service';

/**
 * Dashboard-facing native-cart controls. `POST /catalog/sync` is the "Enable
 * native WhatsApp cart" action: it creates/links the Meta catalog, imports any
 * catalog the seller already has, pushes our inventory up, and turns the feature
 * on. All per-business (JWT-scoped) — a seller can only sync their own catalog.
 */
@Controller('catalog')
@UseGuards(JwtAuthGuard)
export class CatalogController {
  constructor(private readonly sync: CatalogSyncService) {}

  @Get('status')
  status(@CurrentUser() user: AuthenticatedUser) {
    return this.sync.getStatus(user.businessId);
  }

  @Post('sync')
  @HttpCode(HttpStatus.OK)
  syncNow(@CurrentUser() user: AuthenticatedUser) {
    return this.sync.syncNow(user.businessId);
  }

  @Post('disable')
  @HttpCode(HttpStatus.OK)
  async disable(@CurrentUser() user: AuthenticatedUser) {
    await this.sync.setEnabled(user.businessId, false);
    return { ok: true };
  }
}
