import { Injectable } from '@nestjs/common';

import { RedisService } from '../common/services/redis.service';

/**
 * Tracks the WhatsApp 24-hour customer-service window per (business, customer).
 *
 * WhatsApp only allows free-form messages within 24h of the customer's last
 * inbound message. Outside that window the business may only send a pre-approved
 * template. We record an "open" marker in Redis on every inbound customer
 * message (re-set on each one, so the window always reflects the latest), and
 * read it before any business-initiated customer send to decide free-form vs
 * template (see `OutboundNotificationService`).
 *
 * Redis is the right store here: the marker is ephemeral, must expire exactly
 * 24h after the last inbound, and is read on the hot send path.
 */
@Injectable()
export class ConversationWindowService {
  // WhatsApp's customer-service window is 24h from the last inbound message.
  private static readonly WINDOW_TTL_SECONDS = 24 * 60 * 60;

  constructor(private readonly redis: RedisService) {}

  private key(businessId: string, customerPhone: string): string {
    return `wa:cswindow:${businessId}:${normalizePhone(customerPhone)}`;
  }

  /** Call on every inbound customer message — (re)opens the 24h window. */
  async markOpen(businessId: string, customerPhone: string): Promise<void> {
    await this.redis.set(
      this.key(businessId, customerPhone),
      '1',
      'EX',
      ConversationWindowService.WINDOW_TTL_SECONDS,
    );
  }

  /** True while the customer-service window is open (last inbound < 24h ago). */
  async isOpen(businessId: string, customerPhone: string): Promise<boolean> {
    const exists = await this.redis.exists(this.key(businessId, customerPhone));
    return exists === 1;
  }
}

/** Normalize so the inbound key matches the outbound lookup (digits only). */
function normalizePhone(phone: string): string {
  return phone.replace(/[^\d]/g, '');
}
