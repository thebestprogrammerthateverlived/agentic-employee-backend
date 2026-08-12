import { Injectable, Logger } from '@nestjs/common';

import { RedisService } from '../common/services/redis.service';
import {
  BUSINESS_MESSAGES_PER_DAY,
  redisKeys,
  VISITOR_MESSAGES_PER_WINDOW,
  VISITOR_WINDOW_SECONDS,
} from './widget.constants';

export type WidgetRateVerdict =
  | { allowed: true }
  /** This one visitor is going too fast. Others are unaffected. */
  | { allowed: false; reason: 'visitor'; retryAfterSeconds: number }
  /** The seller's daily budget is spent. Everyone gets the degraded reply. */
  | { allowed: false; reason: 'business' };

/**
 * Two independent ceilings on widget traffic.
 *
 * A widget sits on a public page, so anything that can load the page can talk to
 * the agent, and every message costs the seller money at Bedrock. Two different
 * failures need two different limits:
 *
 *  - **One visitor hammering** — a script in a loop. Cap per visitor, short
 *    window. Everyone else keeps chatting.
 *  - **Lots of visitors, or one that rotates its id** — a crawler, or a bad day.
 *    Cap the whole business per day so the bill has a hard ceiling.
 *
 * The per-visitor cap is deliberately the weaker of the two: a visitor id lives
 * in the browser and can be thrown away, so it slows an attacker down but does
 * not stop them. The daily business cap is the one that actually bounds the
 * seller's spend, which is why it degrades the reply rather than erroring.
 */
@Injectable()
export class WidgetRateLimitService {
  private readonly logger = new Logger(WidgetRateLimitService.name);

  constructor(private readonly redis: RedisService) {}

  /**
   * Count this message against both ceilings.
   *
   * Called once per inbound message, BEFORE the LLM runs — counting after would
   * mean the spend has already happened.
   */
  async consume(businessId: string, visitorId: string): Promise<WidgetRateVerdict> {
    const visitorKey = redisKeys.visitorRate(businessId, visitorId);
    const dayKey = redisKeys.businessDaily(businessId, WidgetRateLimitService.today());

    // Pipelined so one round trip covers both counters. INCR-then-EXPIRE is
    // safe here: if the process dies between them the key simply has no TTL for
    // this window, which fails closed (stricter), not open.
    const [visitorCount, businessCount] = await Promise.all([
      this.bump(visitorKey, VISITOR_WINDOW_SECONDS),
      this.bump(dayKey, 24 * 60 * 60),
    ]);

    if (businessCount > BUSINESS_MESSAGES_PER_DAY) {
      // Log once per crossing rather than on every message past the line.
      if (businessCount === BUSINESS_MESSAGES_PER_DAY + 1) {
        this.logger.warn(
          `[widget ${businessId}] daily message cap (${BUSINESS_MESSAGES_PER_DAY}) reached — degrading replies`,
        );
      }
      return { allowed: false, reason: 'business' };
    }

    if (visitorCount > VISITOR_MESSAGES_PER_WINDOW) {
      const ttl = await this.redis.ttl(visitorKey);
      return {
        allowed: false,
        reason: 'visitor',
        retryAfterSeconds: ttl > 0 ? ttl : VISITOR_WINDOW_SECONDS,
      };
    }

    return { allowed: true };
  }

  private async bump(key: string, ttlSeconds: number): Promise<number> {
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, ttlSeconds);
    return count;
  }

  /** UTC day. Deliberately not the seller's local day — one global reset is predictable. */
  private static today(): string {
    return new Date().toISOString().slice(0, 10);
  }
}
