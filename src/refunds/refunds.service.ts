import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import { NotificationType } from '../notifications/dto/notification-type.enum';
import { NotificationsService } from '../notifications/notifications.service';
import {
  PAYMENT_PROVIDER,
  PaymentProvider,
} from '../payment/interfaces/payment-provider.interface';
import { OutboundNotificationService } from '../whatsapp/outbound-notification.service';
import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';
import { RefundType } from './dto/create-refund.dto';
import { RefundExecuteQueue } from './queue/refund-execute.queue';

interface AgentProposal {
  type: 'FULL_REFUND' | 'PARTIAL_REFUND' | 'REPLACEMENT' | 'ESCALATE_NO_PROPOSAL';
  amount?: number;
  items?: { productId: string; quantity?: number }[];
  reasoning: string;
}

/**
 * Refund lifecycle service. Three creation paths:
 *  - createTriage         — AGENT picks up a refund request mid-chat (TRIAGING).
 *  - createManualByOwner  — OWNER opens a refund from the order action bar
 *                            (AWAITING_OWNER, ready to approve).
 *  - proposeOutcome       — agent finishes triage and asks the owner to decide.
 *
 * Approval → executeFlutterwaveRefund: reverses the original split (seller +
 * platform 5%) atomically through Flutterwave; webhook confirms COMPLETED.
 */
@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly sender: WhatsappSenderService,
    private readonly config: ConfigService<EnvConfig, true>,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    private readonly refundExecuteQueue: RefundExecuteQueue,
    // Window-aware customer send (free-form inside 24h, owner template outside).
    private readonly outboundNotifications: OutboundNotificationService,
  ) {}

  async list(
    businessId: string,
    opts: { status?: string; limit?: number },
  ) {
    return this.prisma.refundRequest.findMany({
      where: {
        businessId,
        ...(opts.status ? { status: opts.status as never } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(200, Math.max(1, opts.limit ?? 50)),
      include: {
        order: {
          select: {
            id: true,
            customerPhone: true,
            customerName: true,
            totalAmount: true,
            paymentStatus: true,
            orderStatus: true,
          },
        },
      },
    });
  }

  async getOne(businessId: string, refundRequestId: string) {
    const r = await this.prisma.refundRequest.findUnique({
      where: { id: refundRequestId },
      include: {
        order: { include: { items: true, payment: true } },
        conversation: { select: { id: true, customerPhone: true } },
      },
    });
    if (!r || r.businessId !== businessId) {
      throw new NotFoundException('Refund request not found');
    }
    return r;
  }

  async createTriage(
    businessId: string,
    orderId: string,
    conversationId: string | null,
    customerReason: string,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, businessId: true, paymentStatus: true },
    });
    if (!order || order.businessId !== businessId) {
      throw new NotFoundException('Order not found');
    }
    if (order.paymentStatus !== 'PAID') {
      throw new BadRequestException(
        'Only paid orders can be refunded — this one is not paid.',
      );
    }

    return this.prisma.refundRequest.create({
      data: {
        businessId,
        orderId,
        conversationId: conversationId ?? undefined,
        customerReason: customerReason.slice(0, 2000),
        proofImageUrls: [],
        agentProposal: {
          type: 'PENDING',
          reasoning: 'Triage in progress.',
        } as object,
        status: 'TRIAGING',
      },
    });
  }

  async recordProofImage(
    refundRequestId: string,
    cloudinaryUrl: string,
    geminiDescription?: string,
  ): Promise<void> {
    const r = await this.prisma.refundRequest.findUnique({
      where: { id: refundRequestId },
      select: { id: true, proofImageUrls: true },
    });
    if (!r) return;
    const existing = Array.isArray(r.proofImageUrls)
      ? (r.proofImageUrls as unknown[])
      : [];
    existing.push({ url: cloudinaryUrl, description: geminiDescription ?? null });
    await this.prisma.refundRequest.update({
      where: { id: refundRequestId },
      data: { proofImageUrls: existing as object },
    });
  }

  async proposeOutcome(
    refundRequestId: string,
    proposal: AgentProposal,
  ): Promise<void> {
    const r = await this.prisma.refundRequest.findUnique({
      where: { id: refundRequestId },
      select: { id: true, businessId: true, orderId: true, customerReason: true },
    });
    if (!r) throw new NotFoundException('Refund request not found');

    await this.prisma.refundRequest.update({
      where: { id: refundRequestId },
      data: {
        status: 'AWAITING_OWNER',
        agentProposal: proposal as object,
      },
    });

    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const dashboardUrl = `${frontendUrl}/refund-requests`;

    try {
      await this.notifications.send(
        r.businessId,
        NotificationType.REFUND_ESCALATED,
        null,
        {
          orderId: r.orderId,
          amount: proposal.amount,
          reason: r.customerReason,
          dashboardUrl,
        },
      );
    } catch (err) {
      this.logger.warn(
        `proposeOutcome: notification send failed for ${refundRequestId}: ${(err as Error).message}`,
      );
    }
  }

  async approve(
    refundRequestId: string,
    businessId: string,
    ownerUserId: string,
    modifiedAmount?: number,
  ): Promise<void> {
    const r = await this.prisma.refundRequest.findUnique({
      where: { id: refundRequestId },
      include: { order: { include: { payment: true } } },
    });
    if (!r || r.businessId !== businessId) {
      throw new NotFoundException('Refund request not found');
    }
    if (r.status !== 'AWAITING_OWNER' && r.status !== 'APPROVED') {
      throw new BadRequestException(`Refund cannot be approved from status ${r.status}`);
    }

    await this.prisma.refundRequest.update({
      where: { id: refundRequestId },
      data: {
        status: 'APPROVED',
        ownerDecidedAt: new Date(),
        ownerDecidedBy: ownerUserId,
        ownerDecision: {
          decision: 'APPROVE',
          modifiedAmount: modifiedAmount ?? null,
        } as object,
      },
    });

    // Async execution — RefundExecuteWorker calls Flutterwave + emits the
    // REFUND_EXECUTED notification once the gateway confirms. Decouples the
    // owner-facing approve API from the variable-latency provider call.
    await this.refundExecuteQueue.enqueue({ refundRequestId });
  }

  async reject(
    refundRequestId: string,
    businessId: string,
    ownerUserId: string,
    notes: string,
  ): Promise<void> {
    const r = await this.prisma.refundRequest.findUnique({
      where: { id: refundRequestId },
      include: {
        order: { select: { customerPhone: true, conversationId: true } },
      },
    });
    if (!r || r.businessId !== businessId) {
      throw new NotFoundException('Refund request not found');
    }
    if (r.status !== 'AWAITING_OWNER' && r.status !== 'TRIAGING') {
      throw new BadRequestException(`Refund cannot be rejected from status ${r.status}`);
    }

    await this.prisma.refundRequest.update({
      where: { id: refundRequestId },
      data: {
        status: 'REJECTED',
        ownerDecidedAt: new Date(),
        ownerDecidedBy: ownerUserId,
        ownerDecision: { decision: 'REJECT', notes } as object,
      },
    });

    // Notify the customer — best-effort, never throw out of reject().
    try {
      if (!r.order.conversationId) return;
      const conversation = await this.prisma.conversation.findFirst({
        where: {
          id: r.order.conversationId,
          businessId,
          customerPhone: r.order.customerPhone,
          channel: 'WHATSAPP',
        },
        select: { phoneNumberId: true },
      });
      if (!conversation?.phoneNumberId) return;
      const ctx = await this.sender.getTenantContextForNumber(conversation.phoneNumberId, businessId);
      await this.sender.sendMessageRateLimited(
        ctx.phoneNumberId,
        r.order.customerPhone,
        {
          type: 'text',
          body: `Your refund request has been reviewed. ${notes}`,
        },
        { ctx, businessId, purpose: 'proactive' },
      );
    } catch (err) {
      this.logger.warn(
        `reject: customer notify failed for ${refundRequestId}: ${(err as Error).message}`,
      );
    }
  }

  async executeFlutterwaveRefund(refundRequestId: string): Promise<void> {
    const r = await this.prisma.refundRequest.findUnique({
      where: { id: refundRequestId },
      include: { order: { include: { payment: true } } },
    });
    if (!r) throw new NotFoundException('Refund request not found');
    if (!r.order.payment) {
      await this.markFailed(refundRequestId, 'No payment record for this order.');
      return;
    }

    // Strict null check — Flutterwave's POST /transactions/{id}/refund requires
    // the numeric gateway id. txRef will NOT work here (the API returns
    // "Transaction not found"). Legacy rows missing flwTransactionId must be
    // refunded manually from the Flutterwave dashboard.
    const rawPayment = r.order.payment as unknown as Record<string, unknown>;
    const flwTxId = rawPayment.flwTransactionId as string | undefined;
    if (!flwTxId) {
      this.logger.error(
        `[REFUND] missing flwTransactionId for refund=${refundRequestId} order=${r.orderId} — owner must refund via Flutterwave dashboard`,
      );
      await this.markFailed(
        refundRequestId,
        'Payment missing flwTransactionId — refund via Flutterwave dashboard for legacy orders',
      );
      throw new Error(
        'Payment missing flwTransactionId — refund via Flutterwave dashboard for legacy orders',
      );
    }

    const decision = (r.ownerDecision as Record<string, unknown> | null) ?? {};
    const proposal = (r.agentProposal as Record<string, unknown> | null) ?? {};
    const modifiedAmount =
      typeof decision.modifiedAmount === 'number' ? (decision.modifiedAmount as number) : undefined;
    const amount =
      modifiedAmount ??
      (typeof proposal.amount === 'number' ? (proposal.amount as number) : undefined);

    try {
      const result = await this.provider.refundTransaction(
        flwTxId,
        amount,
        `Refund for order ${r.orderId}`,
      );

      await this.prisma.refundRequest.update({
        where: { id: refundRequestId },
        data: {
          flutterwaveRefundId: result.refundId,
          // Production Flutterwave refunds settle in 3–15 business days — the
          // webhook flips us from APPROVED → EXECUTED on `refund.completed`.
          // Sandbox + mock return COMPLETED inline, so we transition now.
          status: result.status === 'COMPLETED' ? 'EXECUTED' : 'APPROVED',
          executedAt: result.status === 'COMPLETED' ? new Date() : undefined,
        },
      });

      if (result.status === 'COMPLETED') {
        await this.notifyCustomerRefundCompleted(r.businessId, r.orderId);
      }
    } catch (err) {
      await this.markFailed(refundRequestId, (err as Error).message);
    }
  }

  async createManualByOwner(
    businessId: string,
    ownerUserId: string,
    orderId: string,
    type: RefundType,
    amount: number | undefined,
    notes: string | undefined,
    items?: Array<{ orderItemId: string; refundAmount: number }>,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        businessId: true,
        paymentStatus: true,
        totalAmount: true,
      },
    });
    if (!order || order.businessId !== businessId) {
      throw new NotFoundException('Order not found');
    }
    if (order.paymentStatus !== 'PAID') {
      throw new BadRequestException(
        'Only paid orders can be refunded — this one is not paid.',
      );
    }
    if (type === RefundType.PARTIAL_REFUND && (amount == null || amount <= 0)) {
      throw new BadRequestException('Partial refund requires an amount.');
    }

    const proposalAmount =
      type === RefundType.FULL_REFUND ? Number(order.totalAmount) : amount;

    // For PARTIAL_REFUND, persist the per-item breakdown inside agentProposal.items
    // so we keep an audit of which lines were credited back. Top-level `amount`
    // still drives the Flutterwave call.
    const proposal: Record<string, unknown> = {
      type,
      amount: proposalAmount,
      reasoning: notes ?? 'Owner-initiated refund',
    };
    if (type === RefundType.PARTIAL_REFUND && items && items.length > 0) {
      proposal.items = items;
    }

    return this.prisma.refundRequest.create({
      data: {
        businessId,
        orderId,
        customerReason: notes?.slice(0, 2000) ?? 'Owner-initiated refund',
        proofImageUrls: [],
        agentProposal: proposal as object,
        status: 'AWAITING_OWNER',
        ownerDecidedBy: ownerUserId,
      },
    });
  }

  /**
   * Webhook entry — called from PaymentWebhookController when Flutterwave fires
   * `refund.completed`. Idempotent: only flips APPROVED → EXECUTED once.
   */
  async markExecutedByFlutterwaveRefundId(
    flutterwaveRefundId: string,
  ): Promise<void> {
    const r = await this.prisma.refundRequest.findFirst({
      where: { flutterwaveRefundId },
      select: { id: true, businessId: true, orderId: true, status: true },
    });
    if (!r) {
      this.logger.warn(`Refund webhook: unknown flutterwaveRefundId ${flutterwaveRefundId}`);
      return;
    }
    if (r.status === 'EXECUTED') return;

    await this.prisma.refundRequest.update({
      where: { id: r.id },
      data: { status: 'EXECUTED', executedAt: new Date() },
    });

    await this.notifyCustomerRefundCompleted(r.businessId, r.orderId);
  }

  private async markFailed(refundRequestId: string, error: string): Promise<void> {
    this.logger.error(`Refund ${refundRequestId} FAILED: ${error}`);
    await this.prisma.refundRequest.update({
      where: { id: refundRequestId },
      data: {
        status: 'FAILED',
        ownerDecision: {
          ...((await this.prisma.refundRequest.findUnique({
            where: { id: refundRequestId },
            select: { ownerDecision: true },
          }))?.ownerDecision as object | null),
          executionError: error,
        } as object,
      },
    });
  }

  private async notifyCustomerRefundCompleted(
    businessId: string,
    orderId: string,
  ): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { customerPhone: true, totalAmount: true, conversationId: true },
    });
    if (!order) return;
    try {
      const orderShort = orderId.slice(-6).toUpperCase();
      const amount = `₦${Number(order.totalAmount).toLocaleString('en-NG')}`;
      // A refund can complete days after the chat — window-aware send: free-form
      // inside 24h, the owner's approved REFUND_EXECUTED template
      // ({{1}} order #, {{2}} amount) outside it.
      await this.outboundNotifications.sendCustomerTransactional({
        businessId,
        conversationId: order.conversationId,
        customerPhone: order.customerPhone,
        event: 'REFUND_EXECUTED',
        freeFormText: `Good news — your refund has been processed. Please allow 3–15 business days for the funds to reflect in your account.`,
        templateParams: [orderShort, amount],
      });
    } catch (err) {
      this.logger.warn(
        `notifyCustomerRefundCompleted failed for ${orderId}: ${(err as Error).message}`,
      );
    }
  }
}
