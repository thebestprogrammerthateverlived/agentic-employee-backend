import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../common/services/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationType } from '../../notifications/dto/notification-type.enum';
import { BalanceService } from './balance.service';
import { CardService } from './card.service';

/**
 * Hybrid charging: settle service charges from proceeds first, then card if needed.
 * Called by the billing scheduler after monthly billing runs.
 */
@Injectable()
export class HybridChargeService {
  private readonly logger = new Logger(HybridChargeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly balance: BalanceService,
    private readonly card: CardService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Settle any negative balance via card.
   * If proceeds covered everything (netAvailable >= 0), do nothing.
   * If shortfall exists and card on file, charge it.
   * If no card, notify to add one.
   */
  async settleServiceCharges(businessId: string): Promise<void> {
    const bal = await this.balance.getBalance(businessId);

    // Proceeds covered everything — nothing to do
    if (bal.netAvailable >= 0) {
      this.logger.debug(`Business ${businessId}: proceeds covered all charges (net=${bal.netAvailable})`);
      return;
    }

    const shortfall = Math.abs(bal.netAvailable);

    // Check if card on file
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { cardTokenEnc: true },
    });

    if (!biz?.cardTokenEnc) {
      // No card on file — notify to add one
      this.logger.warn(
        `Business ${businessId}: shortfall of ₦${shortfall} but no card on file`,
      );

      this.notifications
        .send(businessId, NotificationType.CARD_UPDATE_REQUIRED, null, {
          shortfall,
        } as never)
        .catch((err: Error) =>
          this.logger.warn(`Failed to send CARD_UPDATE_REQUIRED: ${err.message}`),
        );

      return;
    }

    // Attempt to charge card
    this.logger.log(
      `Business ${businessId}: shortfall of ₦${shortfall}, attempting card charge`,
    );

    const result = await this.card.chargeCard(
      businessId,
      shortfall,
      'Monthly service charges',
    );

    if (!result.success) {
      this.logger.warn(
        `Business ${businessId}: card charge failed (${result.declineType} decline). Dunning will retry.`,
      );
      // Dunning service (Phase 4) will handle retries
    } else {
      this.logger.log(
        `Business ${businessId}: card charged successfully for ₦${shortfall}`,
      );
    }
  }
}
