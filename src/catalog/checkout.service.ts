import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';
import { WhatsappSenderService } from '../whatsapp/whatsapp-sender.service';
import {
  describeRichMessage,
  renderForWhatsapp,
  richMessageType,
} from '../agent/replies/whatsapp-renderer';
import type { OutboundMessage } from '../whatsapp/types/webhook-payload.types';
import { currencyForCountry } from './catalog-mapper';
import { CatalogSyncService } from './catalog-sync.service';
import {
  buildAddressPrompt,
  buildConfirmationCard,
  buildUnmatchedMessage,
  CHECKOUT_TTL_SECONDS,
  pendingCheckoutKey,
  type PendingCheckout,
  type PendingCheckoutItem,
} from './checkout-state';

export interface OrderCheckoutInput {
  businessId: string;
  customerPhone: string; // E.164
  conversationId: string;
  order: {
    catalogId: string;
    note?: string;
    items: {
      productRetailerId: string;
      quantity: number;
      itemPrice: number;
      currency: string;
    }[];
  };
}

/**
 * Turns an inbound native-cart `order` into a priced, confirmable checkout.
 * Runs in the OrderCheckoutWorker a few seconds after the instant ack (so the
 * confirmation card clears the 6s pair cooldown). The customer's follow-up reply
 * (address / Confirm & pay / Keep shopping) is handled deterministically in the
 * AgentOrchestrator, which reads the same Redis pending-checkout state.
 */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly sync: CatalogSyncService,
    private readonly sender: WhatsappSenderService,
  ) {}

  async handleOrder(input: OrderCheckoutInput): Promise<void> {
    const { businessId, customerPhone, conversationId, order } = input;

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { isLive: true, businessType: true, country: true },
    });
    if (!business) return;

    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, businessId, customerPhone, channel: 'WHATSAPP' },
      select: { phoneNumberId: true, customerName: true },
    });
    if (!conversation?.phoneNumberId) return;
    const ctx = await this.sender.getTenantContextForNumber(conversation.phoneNumberId, businessId);

    if (!business.isLive) {
      await this.send(ctx, businessId, customerPhone, conversationId, {
        type: 'text',
        body: "This store isn't taking orders yet. Please check back later!",
      });
      return;
    }

    // Just-in-time freshness: pull ONLY the ordered items from Meta (one fast
    // filtered call) so our price matches what the customer saw — but NEVER make
    // the customer wait: cap it at 1.5s and fall back to our stored price (kept
    // fresh by real-time push + the hourly reconcile) if Meta is slow.
    await Promise.race([
      this.sync
        .reconcile(
          businessId,
          order.items.map((i) => i.productRetailerId),
        )
        .catch((err) =>
          this.logger.warn(`[checkout ${businessId}] JIT reconcile failed: ${(err as Error).message}`),
        ),
      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
    ]);

    const { resolved, unmatched } = await this.sync.resolveOrderItems(
      businessId,
      order.items.map((i) => ({ productRetailerId: i.productRetailerId, quantity: i.quantity })),
    );

    if (!resolved.length) {
      this.logger.warn(`[checkout ${businessId}] no items resolved (unmatched=${unmatched.join(',')})`);
      await this.send(ctx, businessId, customerPhone, conversationId, buildUnmatchedMessage());
      return;
    }
    if (unmatched.length) {
      this.logger.warn(`[checkout ${businessId}] dropped unmatched cart items: ${unmatched.join(',')}`);
    }

    const currency = currencyForCountry(business.country);
    const items: PendingCheckoutItem[] = resolved.map(({ product, quantity }) => ({
      productId: product.id,
      name: product.name,
      quantity,
      unitPrice: Number(product.price),
      imageUrl: product.imageUrl ?? undefined,
    }));
    const subtotal = items.reduce((sum, it) => sum + it.unitPrice * it.quantity, 0);

    // Physical goods need a delivery address; SERVICES don't. Mirrors the AI
    // checkout, which requires a delivery address before creating a payment link.
    const needsAddress = business.businessType !== 'SERVICES';

    const pending: PendingCheckout = {
      conversationId,
      items,
      subtotal,
      currency,
      stage: needsAddress ? 'AWAITING_ADDRESS' : 'AWAITING_CONFIRM',
      customerName: conversation.customerName ?? undefined,
      createdAt: Date.now(),
    };

    await this.redis.set(
      pendingCheckoutKey(businessId, customerPhone),
      JSON.stringify(pending),
      'EX',
      CHECKOUT_TTL_SECONDS,
    );

    // Native cart is a WhatsApp-only flow, so this service renders for WhatsApp
    // at the point of sending rather than threading a neutral reply anywhere.
    const message = needsAddress
      ? buildAddressPrompt(pending)
      : renderForWhatsapp(buildConfirmationCard(pending));
    await this.send(ctx, businessId, customerPhone, conversationId, message);
  }

  /** Send a message + persist it to the conversation (so the owner's chat view shows it). */
  private async send(
    ctx: Awaited<ReturnType<WhatsappSenderService['getTenantContext']>>,
    businessId: string,
    customerPhone: string,
    conversationId: string,
    message: OutboundMessage,
  ): Promise<void> {
    await this.prisma.message.create({
      data: {
        conversationId,
        role: 'ASSISTANT',
        content: describeRichMessage(message),
        messageType: richMessageType(message),
      },
    });
    await this.sender.sendMessageRateLimited(ctx.phoneNumberId, customerPhone, message, {
      ctx,
      businessId,
      // Checkout is a transactional 2-message turn (instant ack → this card), so
      // skip the 6s pair cooldown that would otherwise drop this send.
      bypassPairCooldown: true,
    });
  }
}
