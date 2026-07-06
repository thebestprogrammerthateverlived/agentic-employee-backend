import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from './prisma.service';

/**
 * Bedrock pricing (USD per 1M tokens). Verified 2026-07-06. Update if model changes.
 * Claude Haiku 4.5 is $1.00 input / $5.00 output per 1M tokens on Bedrock
 * (matches Anthropic's list price). Cross-region inference profiles (the `us.`
 * prefix) are billed at the source-region price — no separate surcharge to add.
 * Source: https://aws.amazon.com/bedrock/pricing/
 */
const PRICING: Record<string, { inputPerM: number; outputPerM: number }> = {
  'us.anthropic.claude-haiku-4-5-20251001-v1:0': {
    inputPerM: 1.0,
    outputPerM: 5.0,
  },
  // Fallback for unknown models — conservative estimate.
  _default: { inputPerM: 1.0, outputPerM: 5.0 },
};

export interface UsageRecord {
  businessId: string;
  model: string;
  caller: string;
  inputTokens: number;
  outputTokens: number;
  metadata?: Record<string, unknown>;
}

export interface MonthlyUsageSummary {
  businessId: string;
  month: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  callCount: number;
  byModel: Record<
    string,
    { inputTokens: number; outputTokens: number; costUsd: number; calls: number }
  >;
  byCaller: Record<
    string,
    { inputTokens: number; outputTokens: number; calls: number }
  >;
}

@Injectable()
export class UsageMeteringService {
  private readonly logger = new Logger(UsageMeteringService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Record a single LLM call. Called by the metered wrapper after every invoke.
   * Non-blocking — errors are logged but never bubble up to the caller.
   */
  async record(usage: UsageRecord): Promise<void> {
    try {
      const pricing =
        PRICING[usage.model] ?? PRICING._default;
      // pricing.inputPerM is USD per 1M tokens. To get USD micros:
      // costUsd = (tokens / 1_000_000) * pricePerM
      // costMicros = costUsd * 1_000_000 = tokens * pricePerM
      const costMicros = Math.round(
        usage.inputTokens * pricing.inputPerM +
          usage.outputTokens * pricing.outputPerM,
      );

      await this.prisma.usageLog.create({
        data: {
          businessId: usage.businessId,
          model: usage.model,
          caller: usage.caller,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.inputTokens + usage.outputTokens,
          estimatedCostMicros: costMicros,
          metadata: usage.metadata as object | undefined,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to record usage for business=${usage.businessId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Monthly summary for a business. Used by the dashboard and billing.
   */
  async getMonthlySummary(
    businessId: string,
    year: number,
    month: number,
  ): Promise<MonthlyUsageSummary> {
    const startOfMonth = new Date(year, month - 1, 1);
    const startOfNext = new Date(year, month, 1);

    const logs = await this.prisma.usageLog.findMany({
      where: {
        businessId,
        createdAt: { gte: startOfMonth, lt: startOfNext },
      },
      select: {
        model: true,
        caller: true,
        inputTokens: true,
        outputTokens: true,
        estimatedCostMicros: true,
      },
    });

    const byModel: MonthlyUsageSummary['byModel'] = {};
    const byCaller: MonthlyUsageSummary['byCaller'] = {};
    let totalInput = 0;
    let totalOutput = 0;
    let totalCostMicros = 0;

    for (const log of logs) {
      totalInput += log.inputTokens;
      totalOutput += log.outputTokens;
      totalCostMicros += log.estimatedCostMicros;

      if (!byModel[log.model]) {
        byModel[log.model] = { inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 };
      }
      byModel[log.model].inputTokens += log.inputTokens;
      byModel[log.model].outputTokens += log.outputTokens;
      byModel[log.model].costUsd += log.estimatedCostMicros / 1_000_000;
      byModel[log.model].calls += 1;

      if (!byCaller[log.caller]) {
        byCaller[log.caller] = { inputTokens: 0, outputTokens: 0, calls: 0 };
      }
      byCaller[log.caller].inputTokens += log.inputTokens;
      byCaller[log.caller].outputTokens += log.outputTokens;
      byCaller[log.caller].calls += 1;
    }

    return {
      businessId,
      month: `${year}-${String(month).padStart(2, '0')}`,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      totalTokens: totalInput + totalOutput,
      estimatedCostUsd: totalCostMicros / 1_000_000,
      callCount: logs.length,
      byModel,
      byCaller,
    };
  }

  /**
   * Current-month running total (for the dashboard "bill so far" widget).
   */
  async getCurrentMonthCost(businessId: string): Promise<{
    estimatedCostUsd: number;
    totalTokens: number;
    callCount: number;
  }> {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const result = await this.prisma.usageLog.aggregate({
      where: { businessId, createdAt: { gte: startOfMonth } },
      _sum: { totalTokens: true, estimatedCostMicros: true },
      _count: true,
    });

    return {
      estimatedCostUsd: (result._sum.estimatedCostMicros ?? 0) / 1_000_000,
      totalTokens: result._sum.totalTokens ?? 0,
      callCount: result._count,
    };
  }
}
