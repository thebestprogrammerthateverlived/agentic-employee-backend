import { Injectable } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';

/**
 * Cross-tenant platform metrics for the super-admin dashboard. Generalizes the
 * single-seller TenantService.getDashboardSummary + usage-metering aggregates by
 * dropping the per-business filter. Read-only.
 *
 * NOTE (currency): amounts are summed across sellers and labelled NGN — cohort-1
 * sellers are all NGN. Mixed-currency splitting is a later refinement.
 */
@Injectable()
export class AdminMetricsService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary() {
    const [
      sellersTotal,
      sellersLive,
      sellersConnected,
      sellersCatalog,
      ordersTotal,
      ordersPaid,
      paidAgg,
      usageAgg,
      messages,
      products,
    ] = await this.prisma.$transaction([
      this.prisma.business.count(),
      this.prisma.business.count({ where: { isLive: true } }),
      this.prisma.business.count({ where: { whatsappPhoneNumberId: { not: null } } }),
      this.prisma.business.count({ where: { catalogEnabled: true } }),
      this.prisma.order.count(),
      this.prisma.order.count({ where: { paymentStatus: 'PAID' } }),
      this.prisma.payment.aggregate({
        where: { status: 'PAID' },
        _sum: { amount: true, platformFee: true },
      }),
      this.prisma.usageLog.aggregate({
        _sum: { estimatedCostMicros: true, totalTokens: true },
      }),
      this.prisma.message.count(),
      this.prisma.product.count({ where: { isActive: true } }),
    ]);

    return {
      sellers: {
        total: sellersTotal,
        live: sellersLive,
        connected: sellersConnected,
        catalogEnabled: sellersCatalog,
      },
      orders: { total: ordersTotal, paid: ordersPaid },
      revenue: {
        currency: 'NGN',
        gmv: Number(paidAgg._sum.amount ?? 0),
        platformRevenue: Number(paidAgg._sum.platformFee ?? 0),
      },
      ai: {
        costUsd: (usageAgg._sum.estimatedCostMicros ?? 0) / 1_000_000,
        totalTokens: usageAgg._sum.totalTokens ?? 0,
      },
      messages,
      products,
    };
  }

  async getSellers() {
    const [businesses, paidByBiz, usageByBiz] = await Promise.all([
      this.prisma.business.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          businessName: true,
          ownerEmail: true,
          isLive: true,
          whatsappPhoneNumberId: true,
          catalogEnabled: true,
          country: true,
          createdAt: true,
          _count: { select: { products: true, orders: true } },
        },
      }),
      this.prisma.payment.groupBy({
        by: ['businessId'],
        where: { status: 'PAID' },
        _sum: { amount: true, platformFee: true },
        _count: true,
      }),
      this.prisma.usageLog.groupBy({
        by: ['businessId'],
        _sum: { estimatedCostMicros: true },
      }),
    ]);

    const paidMap = new Map(paidByBiz.map((p) => [p.businessId, p]));
    const usageMap = new Map(usageByBiz.map((u) => [u.businessId, u]));

    return businesses.map((b) => {
      const paid = paidMap.get(b.id);
      const usage = usageMap.get(b.id);
      return {
        id: b.id,
        businessName: b.businessName,
        ownerEmail: b.ownerEmail,
        isLive: b.isLive,
        connected: !!b.whatsappPhoneNumberId,
        catalogEnabled: b.catalogEnabled,
        country: b.country ?? 'NG',
        createdAt: b.createdAt,
        products: b._count.products,
        orders: b._count.orders,
        paidOrders: paid?._count ?? 0,
        gmv: Number(paid?._sum.amount ?? 0),
        platformRevenue: Number(paid?._sum.platformFee ?? 0),
        aiCostUsd: (usage?._sum.estimatedCostMicros ?? 0) / 1_000_000,
      };
    });
  }
}
