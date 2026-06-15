import { Global, Module } from '@nestjs/common';

import { UsageMeteringService } from './usage-metering.service';

@Global()
@Module({
  providers: [UsageMeteringService],
  exports: [UsageMeteringService],
})
export class UsageMeteringModule {}
