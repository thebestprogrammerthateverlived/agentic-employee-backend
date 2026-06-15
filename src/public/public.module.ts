import { Module } from '@nestjs/common';

import { PublicOrderController } from './public-order.controller';

/**
 * Public (no-auth) surface. Currently only the customer-facing track-order
 * page. PrismaService comes from @Global CommonModule.
 *
 * Keep this module thin — every new route here MUST be defended by a token
 * check (timingSafeEqual) and MUST NOT leak owner contact info or other
 * tenants' rows.
 */
@Module({
  controllers: [PublicOrderController],
})
export class PublicModule {}
