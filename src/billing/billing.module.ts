import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { QueueModule } from '../queue/queue.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AuthModule } from '../auth/auth.module';
import { BillingController } from './billing.controller';
import { ServiceCatalogService } from './services/service-catalog.service';
import { ServiceSubscriptionService } from './services/service-subscription.service';
import { MeteringService } from './services/metering.service';
import { LedgerService } from './services/ledger.service';
import { BalanceService } from './services/balance.service';
import { WithdrawalService } from './services/withdrawal.service';
import { CardService } from './services/card.service';
import { HybridChargeService } from './services/hybrid-charge.service';
import { BillingSchedulerService } from './services/billing-scheduler.service';
import { BillingWithdrawalQueue } from './billing.queue';
import { BillingWithdrawalWorker } from './billing.worker';
import { DunningService } from './services/dunning.service';
import { BillingDunningQueue } from './billing-dunning.queue';
import { BillingDunningWorker } from './billing-dunning.worker';

@Module({
  imports: [ConfigModule, QueueModule, NotificationsModule, AuthModule],
  controllers: [BillingController],
  providers: [
    ServiceCatalogService,
    ServiceSubscriptionService,
    MeteringService,
    LedgerService,
    BalanceService,
    WithdrawalService,
    CardService,
    HybridChargeService,
    BillingSchedulerService,
    BillingWithdrawalQueue,
    BillingWithdrawalWorker,
    DunningService,
    BillingDunningQueue,
    BillingDunningWorker,
  ],
  exports: [
    ServiceCatalogService,
    ServiceSubscriptionService,
    MeteringService,
    LedgerService,
    BalanceService,
    WithdrawalService,
    CardService,
    HybridChargeService,
    DunningService,
  ],
})
export class BillingModule {}
