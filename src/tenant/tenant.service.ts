import { Injectable, NotFoundException } from '@nestjs/common';

import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { UpdateProfileDto } from './dto/update-profile.dto';

@Injectable()
export class TenantService {
  constructor(
    private readonly prisma: PrismaService,
    // EncryptionService is injected here even though the public profile
    // endpoint doesn't read tokens — keeps the wiring ready for P2 (WhatsApp
    // token storage) without another constructor change.
    private readonly _encryption: EncryptionService,
  ) {
    void this._encryption;
  }

  async getProfile(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        businessName: true,
        ownerName: true,
        ownerEmail: true,
        ownerPhone: true,
        ownerWhatsappVerified: true,
        aiTone: true,
        aiGreeting: true,
        defaultLanguage: true,
        faq: true,
        customInstructions: true,
        aiFollowupEnabled: true,
        inventoryMode: true,
        onboardingStatus: true,
        isLive: true,
        notificationPrefs: true,
        vatRegistered: true,
        vatNumber: true,
        businessAddress: true,
        receiptFooterNote: true,
        outsideWindowTemplatesEnabled: true,
        eventTemplates: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!business) {
      throw new NotFoundException('Business not found');
    }
    return business;
  }

  /**
   * Lightweight dashboard metrics computed from data we already store — NOT a
   * full analytics layer (revenue time-series / product views / profit
   * breakdown are deliberately deferred). Each figure is a single tenant-scoped
   * count/aggregate, batched in one transaction. Powers the dashboard stat
   * cards. `LOW_STOCK` threshold (≤5) mirrors inventory.service + the frontend.
   */
  async getDashboardSummary(businessId: string) {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { country: true },
    });
    if (!biz) throw new NotFoundException('Business not found');

    const [
      totalOrders,
      paidOrders,
      pendingOrders,
      revenueAgg,
      activeProducts,
      lowStock,
      outOfStock,
      totalConversations,
      needsAttention,
    ] = await this.prisma.$transaction([
      this.prisma.order.count({ where: { businessId } }),
      this.prisma.order.count({ where: { businessId, paymentStatus: 'PAID' } }),
      this.prisma.order.count({
        where: { businessId, paymentStatus: 'PENDING' },
      }),
      this.prisma.order.aggregate({
        where: { businessId, paymentStatus: 'PAID' },
        _sum: { totalAmount: true },
      }),
      this.prisma.product.count({ where: { businessId, isActive: true } }),
      this.prisma.product.count({
        where: { businessId, isActive: true, stockCount: { gt: 0, lte: 5 } },
      }),
      this.prisma.product.count({
        where: { businessId, isActive: true, stockCount: 0 },
      }),
      this.prisma.conversation.count({ where: { businessId } }),
      this.prisma.conversation.count({
        where: { businessId, agentPaused: true },
      }),
    ]);

    return {
      orders: { total: totalOrders, paid: paidOrders, pending: pendingOrders },
      revenue: {
        // Gross of paid orders (includes any shipping folded into totalAmount).
        paidGross: Number(revenueAgg._sum.totalAmount ?? 0),
        currency: (biz.country ?? 'NG').toUpperCase() === 'NG' ? 'NGN' : 'USD',
      },
      products: { active: activeProducts, lowStock, outOfStock },
      conversations: { total: totalConversations, needsAttention },
    };
  }

  async updateProfile(businessId: string, dto: UpdateProfileDto) {
    // Prisma rejects undefined explicitly when validated for `update`, so we
    // build the payload by stripping undefined keys.
    const data = Object.fromEntries(
      Object.entries(dto).filter(([, v]) => v !== undefined),
    );

    return this.prisma.business.update({
      where: { id: businessId },
      data,
      select: {
        id: true,
        businessName: true,
        aiTone: true,
        aiGreeting: true,
        defaultLanguage: true,
        faq: true,
        customInstructions: true,
        aiFollowupEnabled: true,
        notificationPrefs: true,
        vatRegistered: true,
        vatNumber: true,
        businessAddress: true,
        receiptFooterNote: true,
        outsideWindowTemplatesEnabled: true,
        eventTemplates: true,
        updatedAt: true,
      },
    });
  }
}
