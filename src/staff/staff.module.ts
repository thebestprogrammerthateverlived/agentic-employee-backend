import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { StaffController } from './staff.controller';
import { StaffRoleService } from './staff-role.service';
import { StaffService } from './staff.service';

@Module({
  imports: [AuthModule],
  controllers: [StaffController],
  providers: [StaffService, StaffRoleService],
  exports: [StaffService, StaffRoleService],
})
export class StaffModule {}
