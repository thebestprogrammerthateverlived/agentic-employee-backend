import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomUUID } from 'node:crypto';

import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';
import {
  PAYMENT_PROVIDER,
  PaymentProvider,
} from './interfaces/payment-provider.interface';

export interface CreateOrderInput {
  businessId: string;
  conversationId: string;
  customerPhone: string; // E.164 (+234…)
  customerName?: string;
  deliveryAddress?: string;
  items: { productId: string; quantity: number }[];
  /**
   * Optional shipping fee (major units, NGN) to fold into the order total. When
   * the agent has quoted a live shipping rate before payment, it passes the
   * chosen rate here so the customer is charged products + shipping in one go.
   * `shippingLabel` is the carrier/service name persisted for order views.
   * Backward-compatible: omit both for orders without shipping.
   */
  shippingAmount?: number;
  shippingLabel?: string;
}

/**
 * Order/checkout payments (the agent-facing flow). Builds the Order + Payment,
 * asks the provider for a split checkout URL (platform takes its percentage
 * commission via the subaccount), and atomically marks PAID + decrements stock
 * from the webhook. Account/setup-fee logic lives in PaymentAccountService.
 */
@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async createOrderPaymentLink(input: CreateOrderInput) {
    if (!input.items.length) {
      throw new BadRequestException('Order has no items');
    }

    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: input.businessId },
      select: {
        flutterwaveSubaccountId: true,
        revenueSharePercent: true,
        businessName: true,
        isLive: true,
      },
    });
    if (!biz.flutterwaveSubaccountId) {
      throw new BadRequestException(
        "Store hasn't connected a payout account yet.",
      );
    }
    if (!biz.isLive) {
      // Belt + braces — the agent shouldn't ever call this when isLive is false,
      // but reject explicitly so a misrouted call can't take money.
      throw new BadRequestException('Store is not active.');
    }

    // Load + validate products. Snapshot price + name onto OrderItem so a later
    // price/name edit doesn't rewrite history.
    // Resolve each item ref by id OR exact name OR sku — the agent reliably
    // reproduces a product's name but often mangles long opaque cuids.
    const refs = input.items.map((i) => i.productId);
    const products = await this.prisma.product.findMany({
      where: {
        businessId: input.businessId,
        OR: [{ id: { in: refs } }, { name: { in: refs } }, { sku: { in: refs } }],
      },
    });
    const resolveProduct = (ref: string) =>
      products.find((p) => p.id === ref) ??
      products.find((p) => p.name.toLowerCase() === ref.toLowerCase()) ??
      products.find((p) => (p.sku ?? '').toLowerCase() === ref.toLowerCase());

    const orderItemsData = input.items.map((i) => {
      const p = resolveProduct(i.productId);
      if (!p || !p.isActive) {
        throw new NotFoundException(`Product unavailable: ${i.productId}`);
      }
      if (i.quantity < 1) {
        throw new BadRequestException(`Invalid quantity for ${p.name}`);
      }
      if (p.stockCount < i.quantity) {
        throw new BadRequestException(
          `Not enough stock for ${p.name} (asked ${i.quantity}, have ${p.stockCount})`,
        );
      }
      return {
        productId: p.id,
        productName: p.name,
        unitPrice: p.price,
        quantity: i.quantity,
      };
    });

    // Decimal(12,2) is well within JS number safe-range; for higher precision
    // later, swap to a Decimal lib.
    let productsSubtotal = 0;
    for (const it of orderItemsData) {
      productsSubtotal += Number(it.unitPrice) * it.quantity;
    }
    productsSubtotal = Math.round(productsSubtotal * 100) / 100;

    // Shipping is a passthrough to the carrier — folded into the charged total
    // but NOT part of the platform fee base (we don't take a cut of postage).
    const shippingAmount =
      input.shippingAmount && input.shippingAmount > 0
        ? Math.round(input.shippingAmount * 100) / 100
        : 0;
    const shippingLabel = shippingAmount > 0 ? input.shippingLabel ?? null : null;

    const totalAmount = Math.round((productsSubtotal + shippingAmount) * 100) / 100;
    // Platform fee is charged on the products subtotal only.
    const platformFee =
      Math.round(productsSubtotal * biz.revenueSharePercent) / 100;

    const txRef = `order-${input.businessId.slice(-6)}-${randomUUID()}`;
    // 32 random bytes → 64-char hex public-link token. Cryptographically random;
    // compared with timingSafeEqual on the public route to prevent enumeration.
    const publicTrackToken = randomBytes(32).toString('hex');

    const { order, payment } = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          businessId: input.businessId,
          conversationId: input.conversationId,
          customerPhone: input.customerPhone,
          customerName: input.customerName,
          deliveryAddress: input.deliveryAddress,
          totalAmount,
          shippingAmount: shippingAmount > 0 ? shippingAmount : null,
          shippingLabel,
          paymentStatus: 'PENDING',
          orderStatus: 'AWAITING_PAYMENT',
          publicTrackToken,
          items: { create: orderItemsData },
        },
      });
      const payment = await tx.payment.create({
        data: {
          orderId: order.id,
          businessId: input.businessId,
          provider: 'flutterwave',
          txRef,
          amount: totalAmount,
          platformFee,
          status: 'PENDING',
        },
      });
      return { order, payment };
    });

    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const redirectUrl =
      this.config.get('PAYMENT_REDIRECT_URL', { infer: true }) ??
      `${frontendUrl}/payment/callback`;

    // Flutterwave requires customer.email; WhatsApp customers don't always have
    // one, so synthesize a deterministic no-reply placeholder.
    const customerEmail = `wa-${input.customerPhone.replace(/\D/g, '')}@noreply.agentemployee`;

    const { checkoutUrl } = await this.provider.createPaymentLink({
      txRef,
      amount: totalAmount, // NAIRA major units — do NOT ×100
      currency: 'NGN',
      redirectUrl,
      customer: {
        email: customerEmail,
        name: input.customerName,
        phone: input.customerPhone,
      },
      title: biz.businessName,
      description: `Order ${order.id.slice(-6)}`,
      meta: {
        kind: 'order',
        orderId: order.id,
        businessId: input.businessId,
        conversationId: input.conversationId,
      },
      // Split: when there's NO shipping, keep the simple percentage split
      // (platform takes its % of the whole charge = product subtotal). When
      // shipping IS folded in, switch to a FLAT charge = platform commission
      // (on products) PLUS the full shipping fee — the platform settles the
      // postage and pays the carrier (Terminal) from its own wallet, so the
      // seller's subaccount nets products − commission and never receives the
      // shipping money. (Decision 2026-06-10: platform handles Terminal billing.)
      split:
        shippingAmount > 0
          ? {
              subaccountId: biz.flutterwaveSubaccountId,
              chargeType: 'flat',
              charge: Math.round((platformFee + shippingAmount) * 100) / 100,
            }
          : {
              subaccountId: biz.flutterwaveSubaccountId,
              chargeType: 'percentage',
              charge: biz.revenueSharePercent / 100, // 0.05 = platform takes 5%
            },
    });

    await this.prisma.payment.update({
      where: { id: payment.id },
      data: { checkoutUrl },
    });

    this.logger.log(
      `Order ${order.id} created; checkout URL issued (tx ${txRef})`,
    );
    // Public customer-facing track URL (no-auth, token-protected). The agent
    // includes this in its checkout/confirmation message so the customer can
    // tail their order status without logging in.
    const publicTrackUrl = `${frontendUrl}/o/${order.id}/${publicTrackToken}`;
    return {
      orderId: order.id,
      checkoutUrl,
      txRef,
      publicTrackUrl,
      totalAmount,
      shippingAmount: shippingAmount > 0 ? shippingAmount : undefined,
      shippingLabel: shippingLabel ?? undefined,
    };
  }

  async verifyOrderPayment(businessId: string, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { payment: true },
    });
    if (!order || order.businessId !== businessId) {
      throw new NotFoundException('Order not found');
    }
    return {
      orderId: order.id,
      paymentStatus: order.paymentStatus,
      orderStatus: order.orderStatus,
      paid: order.paymentStatus === 'PAID',
    };
  }

  /**
   * Webhook entry point: idempotently marks an order PAID + atomically
   * decrements stock with a conditional updateMany (no overselling on
   * concurrent pays). Returns whether this was the first transition so the
   * webhook can publish `order.paid` exactly once.
   *
   * `flwTransactionId` is Flutterwave's numeric `data.id` from the verified
   * transaction — persisted so future refunds always have the gateway id
   * available (POST /transactions/{id}/refund requires it).
   */
  async markOrderPaidByTxRef(
    txRef: string,
    flwTransactionId?: string | number,
  ): Promise<{ firstTransition: boolean; orderId?: string }> {
    const payment = await this.prisma.payment.findUnique({
      where: { txRef },
      include: { order: { include: { items: true } } },
    });
    if (!payment) {
      this.logger.warn(`Order webhook: no payment for txRef ${txRef}`);
      return { firstTransition: false };
    }
    if (payment.status === 'PAID') {
      return { firstTransition: false, orderId: payment.orderId };
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Re-check inside the tx so concurrent webhooks can't both transition.
      const current = await tx.payment.findUnique({
        where: { id: payment.id },
        select: { status: true },
      });
      if (!current || current.status === 'PAID') {
        return { firstTransition: false, stockIssues: [] as string[] };
      }

      const stockIssues: string[] = [];
      for (const item of payment.order.items) {
        const r = await tx.product.updateMany({
          where: {
            id: item.productId,
            businessId: payment.businessId,
            stockCount: { gte: item.quantity },
          },
          data: { stockCount: { decrement: item.quantity } },
        });
        if (r.count === 0) stockIssues.push(item.productName);
      }

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'PAID',
          ...(flwTransactionId != null
            ? { flwTransactionId: String(flwTransactionId) }
            : {}),
        },
      });
      await tx.order.update({
        where: { id: payment.orderId },
        data: {
          paymentStatus: 'PAID',
          orderStatus: 'PAID',
          // PAID is the initial OrderStatusHistory entry — created here so the
          // public + dashboard timelines have a starting checkpoint.
          statusHistory: {
            create: {
              status: 'PAID',
              changedBy: 'flutterwave-webhook',
              notes: 'Initial PAID transition from payment webhook.',
            },
          },
        },
      });

      return { firstTransition: true, stockIssues };
    });

    if (result.firstTransition && result.stockIssues.length) {
      // Money received but stock ran out between checkout and webhook. The
      // owner-notification worker (P10) will flag this for manual fulfilment.
      this.logger.warn(
        `Order ${payment.orderId} PAID with stock issues: ${result.stockIssues.join(', ')}`,
      );
    }
    if (result.firstTransition) {
      this.logger.log(`Order ${payment.orderId} marked PAID (tx ${txRef})`);
    }
    return { firstTransition: result.firstTransition, orderId: payment.orderId };
  }
}
