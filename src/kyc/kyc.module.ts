import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { KycService } from './kyc.service';
import { KycController } from './kyc.controller';

/**
 * KYC module for BVN verification through Flutterwave.
 * Imports AuthModule for JwtAuthGuard.
 * PrismaService and ConfigService are @Global() and available everywhere.
 */
@Module({
  imports: [AuthModule],
  providers: [KycService],
  controllers: [KycController],
  exports: [KycService],
})
export class KycModule {}
