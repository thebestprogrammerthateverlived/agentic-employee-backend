import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';

import { AdminMetricsService } from './admin-metrics.service';
import { CurrentAdmin } from './current-admin.decorator';
import { AdminLoginDto } from './dto/admin-login.dto';
import { PlatformAdminGuard } from './platform-admin.guard';
import { PlatformAdminService, type AdminIdentity } from './platform-admin.service';

/**
 * Super-admin (platform operator) API. `POST /admin/login` (password + TOTP) is
 * public; everything else is behind PlatformAdminGuard. Cross-tenant reads are
 * audited.
 */
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admins: PlatformAdminService,
    private readonly metrics: AdminMetricsService,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: AdminLoginDto, @Req() req: { ip?: string }) {
    return this.admins.login(dto.email, dto.password, dto.code, req.ip);
  }

  @Get('me')
  @UseGuards(PlatformAdminGuard)
  me(@CurrentAdmin() admin: AdminIdentity) {
    return admin;
  }

  @Get('summary')
  @UseGuards(PlatformAdminGuard)
  async summary(@CurrentAdmin() admin: AdminIdentity) {
    await this.admins.audit(admin.id, 'view_summary');
    return this.metrics.getSummary();
  }

  @Get('sellers')
  @UseGuards(PlatformAdminGuard)
  async sellers(@CurrentAdmin() admin: AdminIdentity) {
    await this.admins.audit(admin.id, 'view_sellers');
    return this.metrics.getSellers();
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PlatformAdminGuard)
  async logoutAll(@CurrentAdmin() admin: AdminIdentity, @Req() req: { ip?: string }) {
    await this.admins.logoutEverywhere(admin.id, req.ip);
    return { ok: true };
  }
}
