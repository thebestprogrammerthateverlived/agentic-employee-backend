import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AdminController } from './admin.controller';
import { AdminMetricsService } from './admin-metrics.service';
import { PlatformAdminGuard } from './platform-admin.guard';
import { PlatformAdminService } from './platform-admin.service';

// Super-admin / platform-operator surface. Self-contained: PrismaService +
// ConfigService are @Global; JwtModule.register({}) provides JwtService (secret +
// TTL passed per-call, mirroring AuthService). No cross-module coupling.
@Module({
  imports: [JwtModule.register({})],
  controllers: [AdminController],
  providers: [PlatformAdminService, AdminMetricsService, PlatformAdminGuard],
})
export class AdminModule {}
