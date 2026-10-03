import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../../common/config/env.config';
import { PrismaService } from '../../common/services/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationType } from '../../notifications/dto/notification-type.enum';
import { BalanceService } from './balance.service';
import { LedgerService } from './ledger.service';
import { BillingWithdrawalQueue } from '../billing.queue';
import { PAYMENT_PROVIDER } from '../../payment/interfaces/payment-provider.interface';

interface WithdrawalBankInfo {
  bankName: string;
  bankAccountNumber: string;
  bankAccountName: string;
}

/**
 * Withdrawal lifecycle: request -> (auto-approve | admin review) -> execute.
 * Below the ADMIN_REVIEW_THRESHOLD_NGN, withdrawals are auto-approved and
 * enqueued immediately. Above the threshold, an admin must approve first.
 */
@Injectable()
export class WithdrawalService {
  private readonly logger = new Logger(WithdrawalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly balance: BalanceService,
    private readonly ledger: LedgerService,
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly notifications: NotificationsService,
    private readonly withdrawalQueue: BillingWithdrawalQueue,
    @Inject(PAYMENT_PROVIDER) private readonly provider: any,
  ) {}

  /**
   * Submit a new withdrawal request. Validates business eligibility and
   * balance sufficiency, then routes to auto-execute or admin review.
   *
   * Bank info is passed explicitly — the Business model only stores
   * `bankAccountLast4` for display; full details come from the frontend
   * (which reads from the Flutterwave subaccount on file).
   */
  async requestWithdrawal(
    businessId: string,
    amountNgn: number,
    bankInfo: WithdrawalBankInfo,
  ) {
    // 0. BVN verification guard — must be verified before withdrawals.
    const bvnCheck = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { bvnVerified: true },
    });
    if (!bvnCheck?.bvnVerified) {
      throw new ForbiddenException(
        'BVN verification is required before withdrawals. Please verify your identity first.',
      );
    }

    // 1. Business must be live.
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { isLive: true },
    });
    if (!business) {
      throw new NotFoundException('Business not found');
    }
    if (!business.isLive) {
      throw new ForbiddenException('Business is not live');
    }

    // 2. No existing deficit.
    const hasDeficit = await this.balance.hasDeficit(businessId);
    if (hasDeficit) {
      throw new BadRequestException(
        'Cannot withdraw while account has a deficit',
      );
    }

    // 3. Amount must not exceed available balance.
    const bal = await this.balance.getBalance(businessId);
    if (amountNgn > bal.netAvailable) {
      throw new BadRequestException(
        `Requested ${amountNgn} NGN but only ${bal.netAvailable} NGN available`,
      );
    }

    // 4. Must leave minimum balance after withdrawal.
    const minBalance = this.config.get('MIN_WITHDRAWAL_BALANCE_NGN', {
      infer: true,
    });
    if (bal.netAvailable - amountNgn < minBalance) {
      throw new BadRequestException(
        `Withdrawal would leave balance below the ${minBalance} NGN minimum`,
      );
    }

    // Route: auto vs admin review.
    const threshold = this.config.get('ADMIN_REVIEW_THRESHOLD_NGN', {
      infer: true,
    });
    const autoApprove = amountNgn < threshold;

    // Cast: withdrawalRequest model added by the billing migration.
    const db = this.prisma as any;
    const withdrawal = await db.withdrawalRequest.create({
      data: {
        businessId,
        amountNgn,
        feesNgn: 0,
        netAmountNgn: amountNgn,
        status: autoApprove ? 'PENDING_AUTO' : 'PENDING_REVIEW',
        bankName: bankInfo.bankName,
        bankAccountNumber: bankInfo.bankAccountNumber,
        bankAccountName: bankInfo.bankAccountName,
      },
    });

    if (autoApprove) {
      await this.withdrawalQueue.enqueue(withdrawal.id);
      this.logger.log(
        `Withdrawal ${withdrawal.id} auto-approved, enqueued for execution`,
      );
    } else {
      this.notifications
        .send(businessId, NotificationType.WITHDRAWAL_REQUESTED, null, {
          withdrawalId: withdrawal.id,
          amountNgn,
        } as never)
        .catch((err: Error) =>
          this.logger.warn(
            `Failed to send WITHDRAWAL_REQUESTED: ${err.message}`,
          ),
        );
      this.logger.log(
        `Withdrawal ${withdrawal.id} pending admin review (${amountNgn} >= ${threshold})`,
      );
    }

    return withdrawal;
  }

  /**
   * Admin approves a pending-review withdrawal: enqueue for execution.
   */
  async approveWithdrawal(withdrawalId: string, adminId: string) {
    const db = this.prisma as any;
    const withdrawal = await db.withdrawalRequest.findUnique({
      where: { id: withdrawalId },
    });
    if (!withdrawal) {
      throw new NotFoundException('Withdrawal request not found');
    }
    if (withdrawal.status !== 'PENDING_REVIEW') {
      throw new BadRequestException(
        `Cannot approve withdrawal in status ${withdrawal.status}`,
      );
    }

    const updated = await db.withdrawalRequest.update({
      where: { id: withdrawalId },
      data: {
        status: 'APPROVED',
        reviewedByAdminId: adminId,
      },
    });

    await this.withdrawalQueue.enqueue(withdrawalId);

    this.notifications
      .send(withdrawal.businessId, NotificationType.WITHDRAWAL_APPROVED, null, {
        withdrawalId,
        amountNgn: withdrawal.amountNgn,
      } as never)
      .catch((err: Error) =>
        this.logger.warn(
          `Failed to send WITHDRAWAL_APPROVED: ${err.message}`,
        ),
      );

    return updated;
  }

  /**
   * Admin rejects a pending-review withdrawal.
   */
  async rejectWithdrawal(
    withdrawalId: string,
    adminId: string,
    reason: string,
  ) {
    const db = this.prisma as any;
    const withdrawal = await db.withdrawalRequest.findUnique({
      where: { id: withdrawalId },
    });
    if (!withdrawal) {
      throw new NotFoundException('Withdrawal request not found');
    }
    if (withdrawal.status !== 'PENDING_REVIEW') {
      throw new BadRequestException(
        `Cannot reject withdrawal in status ${withdrawal.status}`,
      );
    }

    const updated = await db.withdrawalRequest.update({
      where: { id: withdrawalId },
      data: {
        status: 'REJECTED',
        reviewedByAdminId: adminId,
        reviewNote: reason,
      },
    });

    this.notifications
      .send(withdrawal.businessId, NotificationType.WITHDRAWAL_REJECTED, null, {
        withdrawalId,
        amountNgn: withdrawal.amountNgn,
        reason,
      } as never)
      .catch((err: Error) =>
        this.logger.warn(
          `Failed to send WITHDRAWAL_REJECTED: ${err.message}`,
        ),
      );

    return updated;
  }

  /**
   * Execute a withdrawal: debit the ledger and (for MVP) mock the bank
   * transfer. Real Flutterwave transfer integration comes after marketplace
   * approval.
   */
  async executeWithdrawal(withdrawalId: string) {
    const db = this.prisma as any;
    const withdrawal = await db.withdrawalRequest.findUnique({
      where: { id: withdrawalId },
    });
    if (!withdrawal) {
      throw new NotFoundException('Withdrawal request not found');
    }
    if (
      withdrawal.status !== 'PENDING_AUTO' &&
      withdrawal.status !== 'APPROVED'
    ) {
      throw new BadRequestException(
        `Cannot execute withdrawal in status ${withdrawal.status}`,
      );
    }

    try {
      // Real Flutterwave transfer
      const transferRef = `wd-${withdrawalId}-${Date.now()}`;
      const result = await this.provider.createTransfer({
        accountBank: withdrawal.bankAccountNumber.length <= 6 ? withdrawal.bankAccountNumber : '000',
        accountNumber: withdrawal.bankAccountNumber,
        amount: withdrawal.netAmountNgn,
        narration: `AgentEmployee payout – ${withdrawal.bankAccountName}`,
        reference: transferRef,
      });

      // Persist Flutterwave transfer IDs
      await db.withdrawalRequest.update({
        where: { id: withdrawalId },
        data: {
          flwTransferId: String(result.transferId),
          flwTransferRef: transferRef,
          status: 'PROCESSING',
        },
      });

      this.logger.log(
        `Withdrawal ${withdrawalId} transfer initiated: FLW ID ${result.transferId}, ref ${transferRef}`,
      );
    } catch (err) {
      this.logger.error(
        `Withdrawal ${withdrawalId} failed: ${(err as Error).message}`,
      );
      await db.withdrawalRequest.update({
        where: { id: withdrawalId },
        data: {
          status: 'FAILED',
          failureReason: (err as Error).message,
        },
      });
      throw err;
    }
  }

  /**
   * Create an auto-payout withdrawal request. This is called by the
   * BillingSchedulerService when checking for 60-day auto-payouts. It reuses
   * the bank details from the business's last successful withdrawal.
   */
  async createAutoPayoutRequest(businessId: string, amountNgn: number): Promise<void> {
    // Get bank details from the last successful withdrawal, or from the business profile
    const db = this.prisma as any;
    const lastCompleted = await db.withdrawalRequest.findFirst({
      where: { businessId, status: 'COMPLETED' },
      orderBy: { completedAt: 'desc' },
      select: { bankName: true, bankAccountNumber: true, bankAccountName: true },
    });

    if (!lastCompleted) {
      this.logger.warn(
        `Cannot auto-payout for ${businessId} — no previous successful withdrawal with bank details`,
      );
      return;
    }

    // Create the withdrawal using the existing requestWithdrawal flow
    // This will apply all guardrails (isLive, no deficit, etc.) and route through auto-approve or admin review
    await this.requestWithdrawal(businessId, amountNgn, {
      bankName: lastCompleted.bankName,
      bankAccountNumber: lastCompleted.bankAccountNumber,
      bankAccountName: lastCompleted.bankAccountName,
    });
  }

  /**
   * List withdrawals awaiting admin review.
   */
  async getPendingReviews() {
    return (this.prisma as any).withdrawalRequest.findMany({
      where: { status: 'PENDING_REVIEW' },
      orderBy: { requestedAt: 'asc' },
    });
  }

  /**
   * Complete a transfer via webhook (transfer.completed).
   * Marks withdrawal COMPLETED, debits ledger, notifies business.
   */
  async completeTransfer(flwTransferRef: string): Promise<void> {
    const db = this.prisma as any;
    const withdrawal = await db.withdrawalRequest.findFirst({
      where: { flwTransferRef },
    });

    if (!withdrawal) {
      this.logger.warn(`Transfer completion: no withdrawal found for ref ${flwTransferRef}`);
      return;
    }

    if (withdrawal.status === 'COMPLETED') {
      this.logger.debug(`Transfer ${flwTransferRef} already completed (idempotent)`);
      return;
    }

    await db.withdrawalRequest.update({
      where: { id: withdrawal.id },
      data: { status: 'COMPLETED', completedAt: new Date() },
    });

    await this.ledger.debitWithdrawal(
      withdrawal.businessId,
      withdrawal.id,
      withdrawal.amountNgn,
      withdrawal.feesNgn,
    );

    this.notifications
      .send(
        withdrawal.businessId,
        NotificationType.PAYOUT_COMPLETED,
        null,
        {
          withdrawalId: withdrawal.id,
          amountNgn: withdrawal.amountNgn,
        } as never,
      )
      .catch((err: Error) =>
        this.logger.warn(
          `Failed to send PAYOUT_COMPLETED: ${err.message}`,
        ),
      );

    this.logger.log(`Withdrawal ${withdrawal.id} completed via FLW transfer ${flwTransferRef}`);
  }

  /**
   * Fail a transfer via webhook (transfer.failed).
   * Marks withdrawal FAILED with reason, notifies business.
   */
  async failTransfer(flwTransferRef: string, reason: string): Promise<void> {
    const db = this.prisma as any;
    const withdrawal = await db.withdrawalRequest.findFirst({
      where: { flwTransferRef },
    });

    if (!withdrawal) {
      this.logger.warn(`Transfer failure: no withdrawal found for ref ${flwTransferRef}`);
      return;
    }

    if (withdrawal.status === 'FAILED') {
      this.logger.debug(`Transfer ${flwTransferRef} already marked failed (idempotent)`);
      return;
    }

    await db.withdrawalRequest.update({
      where: { id: withdrawal.id },
      data: {
        status: 'FAILED',
        failureReason: reason,
      },
    });

    this.notifications
      .send(
        withdrawal.businessId,
        NotificationType.PAYOUT_FAILED,
        null,
        {
          withdrawalId: withdrawal.id,
          amountNgn: withdrawal.amountNgn,
          reason,
        } as never,
      )
      .catch((err: Error) =>
        this.logger.warn(
          `Failed to send PAYOUT_FAILED: ${err.message}`,
        ),
      );

    this.logger.log(`Withdrawal ${withdrawal.id} failed via FLW transfer ${flwTransferRef}: ${reason}`);
  }
}
