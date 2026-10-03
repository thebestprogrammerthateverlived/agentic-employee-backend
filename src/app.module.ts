import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { validateEnv } from './common/config/env.validation';
import { CommonModule } from './common/common.module';
import { CloudinaryModule } from './common/services/cloudinary.module';
import { UsageMeteringModule } from './common/services/usage-metering.module';
import { AuthModule } from './auth/auth.module';
import { TenantModule } from './tenant/tenant.module';
import { WhatsappModule } from './whatsapp/whatsapp.module';
import { OnboardingModule } from './onboarding/onboarding.module';
import { InventoryModule } from './inventory/inventory.module';
import { CatalogModule } from './catalog/catalog.module';
import { PaymentModule } from './payment/payment.module';
import { BillingModule } from './billing/billing.module';
import { KycModule } from './kyc/kyc.module';
import { OrdersModule } from './orders/orders.module';
import { ConversationsModule } from './conversations/conversations.module';
import { ShippingModule } from './shipping/shipping.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ReceiptsModule } from './receipts/receipts.module';
import { RefundsModule } from './refunds/refunds.module';
import { PublicModule } from './public/public.module';
import { AdminModule } from './admin/admin.module';
import { ReengagementModule } from './reengagement/reengagement.module';
import { MerchantModule } from './merchant/merchant.module';
import { WidgetModule } from './widget/widget.module';
import { MarketingModule } from './marketing/marketing.module';
import { StaffModule } from './staff/staff.module';
import { HealthController } from './health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnv,
    }),
    CommonModule,
    CloudinaryModule,
    UsageMeteringModule,
    AuthModule,
    TenantModule,
    WhatsappModule,
    OnboardingModule,
    InventoryModule,
    PaymentModule,
    BillingModule,
    KycModule,
    CatalogModule,
    OrdersModule,
    ConversationsModule,
    ShippingModule,
    NotificationsModule,
    ReceiptsModule,
    RefundsModule,
    PublicModule,
    AdminModule,
    ReengagementModule,
    // @Global — AgentGraphService injects MerchantActionService without an
    // import, avoiding another edge in the Agent/Whatsapp/Queue cycle.
    MerchantModule,
    WidgetModule,
    MarketingModule,
    StaffModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
