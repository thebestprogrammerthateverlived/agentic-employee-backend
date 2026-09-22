import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';

import { EnvConfig } from '../common/config/env.config';
import { EmailService } from '../common/services/email.service';
import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';

/**
 * Data deletion service for Meta/Facebook compliance.
 *
 * When a user requests data deletion from their Facebook account settings,
 * Meta POSTs to our data deletion callback URL. We must:
 * 1. Verify the signed_request signature
 * 2. Queue the deletion (can take up to 30 days per Meta policy)
 * 3. Return a confirmation_code + status URL immediately
 * 4. Actually delete the data asynchronously
 * 5. Allow the user to check status via the URL
 *
 * See: https://developers.facebook.com/docs/apps/delete-data/
 */
@Injectable()
export class DataDeletionService {
  private readonly logger = new Logger(DataDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly email: EmailService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  /**
   * Parse and verify Meta's signed_request payload.
   *
   * Format: base64url(signature).base64url(payload)
   * Signature = HMAC-SHA256(payload, app_secret)
   *
   * Returns the user_id from the payload if valid, throws otherwise.
   */
  private parseSignedRequest(signedRequest: string): string {
    const appSecret = this.config.get('META_APP_SECRET', { infer: true });

    if (!appSecret) {
      throw new Error('META_APP_SECRET not configured');
    }

    const [encodedSig, encodedPayload] = signedRequest.split('.');

    if (!encodedSig || !encodedPayload) {
      throw new Error('Invalid signed_request format');
    }

    // Meta uses base64url (not standard base64)
    const base64UrlDecode = (str: string): Buffer => {
      const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
      return Buffer.from(base64, 'base64');
    };

    const sig = base64UrlDecode(encodedSig);
    const payload = base64UrlDecode(encodedPayload);

    // Verify signature (constant-time compare to prevent timing attacks)
    const expectedSig = crypto
      .createHmac('sha256', appSecret)
      .update(encodedPayload)
      .digest();

    if (
      sig.length !== expectedSig.length ||
      !crypto.timingSafeEqual(sig, expectedSig)
    ) {
      throw new Error('Invalid signed_request signature');
    }

    // Parse the payload JSON and extract user_id
    const data = JSON.parse(payload.toString('utf8'));
    if (!data.user_id) {
      throw new Error('No user_id in signed_request payload');
    }

    return data.user_id;
  }

  /**
   * Initiate a data deletion request from Meta.
   *
   * Returns a confirmation_code and status URL immediately. The actual
   * deletion happens asynchronously in the background.
   */
  async requestDeletion(
    signedRequest: string,
  ): Promise<{ confirmation_code: string; url: string }> {
    const metaUserId = this.parseSignedRequest(signedRequest);
    const confirmationCode = crypto.randomBytes(16).toString('hex');

    const business = await this.prisma.business.findFirst({
      where: {
        OR: [
          { whatsappBusinessId: metaUserId },
          { whatsappWabaId: metaUserId },
        ],
      },
      select: {
        id: true,
        ownerEmail: true,
        businessName: true,
      },
    });

    if (!business) {
      this.logger.warn(
        `Data deletion requested for unknown Meta user_id=${metaUserId}`,
      );
    }

    const thirtyDaysSeconds = 30 * 24 * 60 * 60;
    await this.redis.setex(
      `data_deletion:${confirmationCode}`,
      thirtyDaysSeconds,
      JSON.stringify({
        metaUserId,
        businessId: business?.id ?? null,
        businessEmail: business?.ownerEmail ?? null,
        businessName: business?.businessName ?? null,
        requestedAt: new Date().toISOString(),
        status: 'PENDING',
        completedAt: null,
      }),
    );

    if (business) {
      this.logger.log(
        `[DATA_DELETION] Processing deletion for business=${business.id} confirmation=${confirmationCode}`,
      );

      try {
        await this.email.sendMail({
          to: business.ownerEmail,
          subject: 'Data Deletion Request Received',
          text: `We've received a request to delete your data for ${business.businessName}.\n\nIf you did not request this, please contact support immediately at ${this.config.get('EMAIL_FROM', { infer: true })}.\n\nYour confirmation code is: ${confirmationCode}\n\nThis deletion will be processed shortly as required by Meta/Facebook policy.`,
        });
      } catch (err) {
        this.logger.error(
          `Failed to send deletion notification email: ${err}`,
        );
      }

      // Execute deletion async — Meta expects an immediate response, actual
      // deletion happens in the background. No await here.
      setImmediate(() => {
        this.executeDataDeletion(business.id)
          .then(() => this.markDeletionCompleted(confirmationCode))
          .catch((err) =>
            this.logger.error(
              `[DATA_DELETION] Failed for business=${business.id}: ${err}`,
            ),
          );
      });
    }

    // 6. Build the status URL
    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const statusUrl = `${frontendUrl}/data-deletion-status/${confirmationCode}`;

    return {
      confirmation_code: confirmationCode,
      url: statusUrl,
    };
  }

  /**
   * Check the status of a data deletion request.
   */
  async checkDeletionStatus(confirmationCode: string): Promise<{
    status: 'PENDING' | 'COMPLETED' | 'NOT_FOUND';
    requestedAt?: string;
    completedAt?: string;
  }> {
    const data = await this.redis.get(`data_deletion:${confirmationCode}`);

    if (!data) {
      return { status: 'NOT_FOUND' };
    }

    const parsed = JSON.parse(data);
    return {
      status: parsed.status,
      requestedAt: parsed.requestedAt,
      completedAt: parsed.completedAt ?? undefined,
    };
  }

  /**
   * Execute the actual data deletion for a business.
   *
   * This is the same logic as the existing users:delete script, but wrapped
   * in a service method for programmatic use.
   *
   * IMPORTANT: This is a destructive operation. All data for this business
   * will be permanently deleted.
   */
  async executeDataDeletion(businessId: string): Promise<void> {
    this.logger.warn(
      `[DATA_DELETION] Executing deletion for business=${businessId}`,
    );

    // Delete in correct FK order (same as users:delete script)
    await this.prisma.$transaction(async (tx) => {
      // 1. OrderItem (FK to Order)
      await tx.orderItem.deleteMany({ where: { order: { businessId } } });

      // 2. Payment (FK to Order)
      await tx.payment.deleteMany({ where: { businessId } });

      // 3. OrderStatusHistory (FK to Order)
      await tx.orderStatusHistory.deleteMany({
        where: { order: { businessId } },
      });

      // 4. Order
      await tx.order.deleteMany({ where: { businessId } });

      // 5. Message (FK to Conversation)
      await tx.message.deleteMany({ where: { conversation: { businessId } } });

      // 6. Conversation
      await tx.conversation.deleteMany({ where: { businessId } });

      // 7. Product
      await tx.product.deleteMany({ where: { businessId } });

      // 8. Shipment
      await tx.shipment.deleteMany({ where: { businessId } });

      // 9. Notification
      await tx.notification.deleteMany({ where: { businessId } });

      // 10. RefundRequest
      await tx.refundRequest.deleteMany({ where: { businessId } });

      // 10.5. PhoneNumber + WhatsappAccount (Stage 3 new-schema tables)
      const waAccounts = await tx.whatsappAccount.findMany({
        where: { businessId },
        select: { id: true },
      });
      if (waAccounts.length > 0) {
        await tx.phoneNumber.deleteMany({
          where: { whatsappAccountId: { in: waAccounts.map((w) => w.id) } },
        });
        await tx.whatsappAccount.deleteMany({ where: { businessId } });
      }

      // 11. PlatformControlSession
      await tx.platformControlSession.deleteMany({ where: { businessId } });

      // 12. Organization (if 1:1)
      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { organizationId: true },
      });
      if (business?.organizationId) {
        await tx.organization.delete({
          where: { id: business.organizationId },
        });
      }

      // 13. Business (root)
      await tx.business.delete({ where: { id: businessId } });
    });

    // 14. Clear Redis state (agent state, rate limits, caches)
    const keys = await this.redis.keys(`*${businessId}*`);
    if (keys.length > 0) {
      await this.redis.del(...keys);
    }

    this.logger.log(
      `[DATA_DELETION] Completed deletion for business=${businessId}`,
    );
  }

  /**
   * Mark a deletion request as completed.
   */
  async markDeletionCompleted(confirmationCode: string): Promise<void> {
    const data = await this.redis.get(`data_deletion:${confirmationCode}`);
    if (!data) {
      throw new Error('Deletion request not found');
    }

    const parsed = JSON.parse(data);
    parsed.status = 'COMPLETED';
    parsed.completedAt = new Date().toISOString();

    // Keep the record for 30 days so user can verify completion
    const thirtyDaysSeconds = 30 * 24 * 60 * 60;
    await this.redis.setex(
      `data_deletion:${confirmationCode}`,
      thirtyDaysSeconds,
      JSON.stringify(parsed),
    );

    // Send confirmation email
    if (parsed.businessEmail) {
      try {
        await this.email.sendMail({
          to: parsed.businessEmail,
          subject: 'Data Deletion Completed',
          text: `Your data deletion request has been completed.\n\nAll data for ${parsed.businessName ?? 'your business'} has been permanently deleted from our systems.\n\nConfirmation code: ${confirmationCode}`,
        });
      } catch (err) {
        this.logger.error(`Failed to send deletion confirmation email: ${err}`);
      }
    }
  }
}
