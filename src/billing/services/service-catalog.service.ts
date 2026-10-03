import {
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../../common/config/env.config';
import { PrismaService } from '../../common/services/prisma.service';

// Use string literals matching the Prisma PricingModel enum rather than
// importing the generated enum (which doesn't exist until the billing
// migration is applied and `prisma generate` is re-run).
type PricingModelStr = 'PER_USE' | 'FLAT_MONTHLY' | 'TIERED_MONTHLY';

interface ServiceSeed {
  key: string;
  name: string;
  description: string;
  pricingModel: PricingModelStr;
  unitPriceNgn: number | null;
  flatPriceNgn: number | null;
  realCostNgnPerUnit: number | null;
  freeAllowance: number | null;
  blockSize: number | null;
}

interface ServiceExplainer {
  price: string;
  description: string;
  costBreakdown: string;
}

@Injectable()
export class ServiceCatalogService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ServiceCatalogService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.seedFromEnv();
    } catch (err) {
      this.logger.error(
        `Failed to seed service catalog: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Upsert all 7 service rows from environment config.
   */
  async seedFromEnv(): Promise<void> {
    const catalog = this.buildCatalog();
    // Cast: the Service model is added by the billing migration.
    const svc = this.prisma as any;

    for (const row of catalog) {
      await svc.service.upsert({
        where: { key: row.key },
        update: {
          name: row.name,
          description: row.description,
          pricingModel: row.pricingModel,
          unitPriceNgn: row.unitPriceNgn,
          flatPriceNgn: row.flatPriceNgn,
          realCostNgnPerUnit: row.realCostNgnPerUnit,
          freeAllowance: row.freeAllowance,
          blockSize: row.blockSize,
          active: true,
        },
        create: {
          key: row.key,
          name: row.name,
          description: row.description,
          pricingModel: row.pricingModel,
          unitPriceNgn: row.unitPriceNgn,
          flatPriceNgn: row.flatPriceNgn,
          realCostNgnPerUnit: row.realCostNgnPerUnit,
          freeAllowance: row.freeAllowance,
          blockSize: row.blockSize,
        },
      });
    }

    this.logger.log(`Seeded ${catalog.length} services from env config`);
  }

  /**
   * Return all active services.
   */
  async getAll() {
    return (this.prisma as any).service.findMany({ where: { active: true } });
  }

  /**
   * Return a single service by key, or throw NotFoundException.
   */
  async getByKey(key: string) {
    const svc = await (this.prisma as any).service.findUnique({ where: { key } });
    if (!svc) {
      throw new NotFoundException(`Service '${key}' not found`);
    }
    return svc;
  }

  /**
   * Human-readable pricing explanation for a service.
   */
  getExplainer(key: string): ServiceExplainer {
    const catalog = this.buildCatalog();
    const svc = catalog.find((s) => s.key === key);
    if (!svc) {
      throw new NotFoundException(`Service '${key}' not in catalog`);
    }

    switch (svc.key) {
      case 'AI_ASSISTANT':
        return {
          price: `${svc.unitPriceNgn} NGN per conversation`,
          description: 'AI-powered WhatsApp assistant for customer inquiries',
          costBreakdown: `Real cost: ${svc.realCostNgnPerUnit} NGN per conversation (Bedrock API). Margin: ${(svc.unitPriceNgn ?? 0) - (svc.realCostNgnPerUnit ?? 0)} NGN.`,
        };
      case 'OUTREACH':
        return {
          price: `${svc.unitPriceNgn} NGN per outreach message`,
          description: 'AI-powered customer re-engagement messages',
          costBreakdown: `Real cost: ${svc.realCostNgnPerUnit} NGN per message (Meta template + Bedrock). Margin: ${(svc.unitPriceNgn ?? 0) - (svc.realCostNgnPerUnit ?? 0)} NGN.`,
        };
      case 'INVENTORY_MANAGEMENT':
        return {
          price: `First ${svc.freeAllowance} products free, then ${svc.flatPriceNgn} NGN per ${svc.blockSize} products/month`,
          description: 'Catalog management with sync and search',
          costBreakdown: 'Priced on value.',
        };
      case 'SALES_INSIGHTS':
        return {
          price: `${svc.flatPriceNgn} NGN base, then per ${svc.blockSize}-order block`,
          description: 'Sales analytics and insights dashboard',
          costBreakdown: 'Priced on value.',
        };
      case 'STAFF_SEAT':
        return {
          price: `${svc.flatPriceNgn} NGN/month per extra seat (first ${svc.freeAllowance} free)`,
          description: 'Additional staff access to the dashboard',
          costBreakdown: 'Priced on value.',
        };
      case 'EXTRA_WHATSAPP_NUMBER':
        return {
          price: `${svc.flatPriceNgn} NGN/month per extra number (first ${svc.freeAllowance} free)`,
          description: 'Additional WhatsApp business numbers',
          costBreakdown: 'Priced on value.',
        };
      case 'RECEIPTS':
        return {
          price: 'Free (included)',
          description: 'PDF receipt generation and delivery',
          costBreakdown: 'Priced on value.',
        };
      default:
        return {
          price: 'Contact support',
          description: svc.description,
          costBreakdown: 'Priced on value.',
        };
    }
  }

  // ---- internal ----

  private buildCatalog(): ServiceSeed[] {
    return [
      {
        key: 'AI_ASSISTANT',
        name: 'AI Assistant',
        description: 'AI-powered WhatsApp sales and support agent',
        pricingModel: 'PER_USE',
        unitPriceNgn: this.config.get('AI_ASSISTANT_PRICE_NGN', { infer: true }),
        flatPriceNgn: null,
        realCostNgnPerUnit: this.config.get('AI_ASSISTANT_COST_NGN', { infer: true }),
        freeAllowance: null,
        blockSize: null,
      },
      {
        key: 'OUTREACH',
        name: 'Outreach',
        description: 'AI-powered customer re-engagement and follow-up',
        pricingModel: 'PER_USE',
        unitPriceNgn: this.config.get('OUTREACH_PRICE_NGN', { infer: true }),
        flatPriceNgn: null,
        realCostNgnPerUnit: this.config.get('OUTREACH_COST_NGN', { infer: true }),
        freeAllowance: null,
        blockSize: null,
      },
      {
        key: 'INVENTORY_MANAGEMENT',
        name: 'Inventory Management',
        description: 'Product catalog with sync, search, and bulk operations',
        pricingModel: 'TIERED_MONTHLY',
        unitPriceNgn: null,
        flatPriceNgn: this.config.get('CATALOG_BLOCK_PRICE_NGN', { infer: true }),
        realCostNgnPerUnit: null,
        freeAllowance: this.config.get('CATALOG_FREE_PRODUCTS', { infer: true }),
        blockSize: this.config.get('CATALOG_BLOCK_SIZE', { infer: true }),
      },
      {
        key: 'SALES_INSIGHTS',
        name: 'Sales Insights',
        description: 'Sales analytics dashboard with trends and summaries',
        pricingModel: 'TIERED_MONTHLY',
        unitPriceNgn: null,
        flatPriceNgn: this.config.get('SALES_INSIGHTS_BASE_PRICE_NGN', { infer: true }),
        realCostNgnPerUnit: null,
        freeAllowance: null,
        blockSize: this.config.get('SALES_INSIGHTS_ORDER_BLOCK', { infer: true }),
      },
      {
        key: 'STAFF_SEAT',
        name: 'Staff Seat',
        description: 'Additional team member access',
        pricingModel: 'FLAT_MONTHLY',
        unitPriceNgn: null,
        flatPriceNgn: this.config.get('STAFF_SEAT_PRICE_NGN', { infer: true }),
        realCostNgnPerUnit: null,
        freeAllowance: 1,
        blockSize: null,
      },
      {
        key: 'EXTRA_WHATSAPP_NUMBER',
        name: 'Extra WhatsApp Number',
        description: 'Additional WhatsApp business number',
        pricingModel: 'FLAT_MONTHLY',
        unitPriceNgn: null,
        flatPriceNgn: this.config.get('EXTRA_NUMBER_PRICE_NGN', { infer: true }),
        realCostNgnPerUnit: null,
        freeAllowance: this.config.get('FREE_WHATSAPP_NUMBERS', { infer: true }),
        blockSize: null,
      },
      {
        key: 'RECEIPTS',
        name: 'Receipts',
        description: 'PDF receipt generation and email delivery',
        pricingModel: 'PER_USE',
        unitPriceNgn: 0,
        flatPriceNgn: null,
        realCostNgnPerUnit: 5,
        freeAllowance: null,
        blockSize: null,
      },
    ];
  }
}
