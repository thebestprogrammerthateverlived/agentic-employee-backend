import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import {
  ResolvedOperation,
  StockAgentGraphService,
  InventoryMode,
} from './stock-agent-graph.service';

/**
 * Short-lived per-business state. The owner is human-in-the-loop, so a 10-min
 * TTL is plenty — much shorter than the customer agent's 24h. If the owner
 * walks away mid-review, the next message starts fresh rather than confirming
 * a stale operation.
 */
const PENDING_TTL_SECONDS = 10 * 60;

@Injectable()
export class StockAgentService {
  private readonly logger = new Logger(StockAgentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly graph: StockAgentGraphService,
  ) {}

  /**
   * Public entry called by the control router. Loads pending review state,
   * runs the graph, and persists/clears state based on the graph's verdict.
   *
   * Returns the WhatsApp text to send back to the owner. The caller (control
   * router) handles the actual send via WhatsappSenderService on the platform
   * control number, so errors surface cleanly via NestJS exception filters.
   */
  async handleControlMessage(
    businessId: string,
    ownerPhone: string,
    message: string,
  ): Promise<string> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        businessName: true,
        inventoryMode: true,
        googleSheetId: true,
      },
    });
    if (!business) {
      this.logger.warn(
        `Stock agent invoked for missing business ${businessId} — owner ${ownerPhone}`,
      );
      return "Sorry, I couldn't find your business profile. Please re-login on the dashboard.";
    }

    const pendingReview = await this.loadPending(businessId);

    const result = await this.graph.run({
      businessId,
      businessName: business.businessName,
      inventoryMode: business.inventoryMode as InventoryMode,
      googleSheetId: business.googleSheetId,
      ownerPhone,
      message,
      pendingReview,
    });

    if (result.newPending) {
      await this.savePending(businessId, result.newPending);
    } else {
      await this.clearPending(businessId);
    }

    return result.reply;
  }

  // -----------------------------------------------------------------------
  // Pending review-list state (Redis, 10-min TTL)
  // -----------------------------------------------------------------------

  private stateKey(businessId: string): string {
    return `agent:stock:state:${businessId}`;
  }

  private async loadPending(businessId: string): Promise<ResolvedOperation[] | null> {
    const raw = await this.redis.get(this.stateKey(businessId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as ResolvedOperation[];
      return Array.isArray(parsed) ? parsed : null;
    } catch (err) {
      this.logger.warn(
        `Corrupted stock-agent pending state for ${businessId} — clearing: ${(err as Error).message}`,
      );
      await this.clearPending(businessId);
      return null;
    }
  }

  private async savePending(
    businessId: string,
    pending: ResolvedOperation[],
  ): Promise<void> {
    await this.redis.set(
      this.stateKey(businessId),
      JSON.stringify(pending),
      'EX',
      PENDING_TTL_SECONDS,
    );
  }

  private async clearPending(businessId: string): Promise<void> {
    await this.redis.del(this.stateKey(businessId));
  }
}
