import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { FastifyRequest } from 'fastify';

import { EnvConfig } from '../common/config/env.config';
import {
  APP_LEVEL_BUSINESS_ID,
  WebhookEventsService,
} from './webhook-events.service';

/**
 * Verifies Meta's X-Hub-Signature-256 against the raw request body using
 * HMAC-SHA256 keyed with META_APP_SECRET. Fails closed (401) on any mismatch
 * — invariant: no unsigned or wrongly-signed payload reaches business logic.
 *
 * Also records a `signatureValid:false` entry to the app-level webhook health
 * feed before throwing, so operators can see attempted-but-rejected hits on
 * the health page.
 */
@Injectable()
export class WhatsappSignatureGuard implements CanActivate {
  private readonly logger = new Logger(WhatsappSignatureGuard.name);

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly events: WebhookEventsService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<
      FastifyRequest & { rawBody?: string | Buffer }
    >();

    const secret = this.config.get('META_APP_SECRET', { infer: true });
    if (!secret) {
      // Boot is allowed without META_APP_SECRET so the app can scaffold; if
      // a real Meta webhook ever fires while it's missing, fail loudly.
      throw new ServiceUnavailableException(
        'META_APP_SECRET not configured — refusing to accept webhooks',
      );
    }

    const provided = req.headers['x-hub-signature-256'];
    if (typeof provided !== 'string' || !provided.startsWith('sha256=')) {
      this.logger.warn('Webhook rejected: missing or malformed X-Hub-Signature-256');
      await this.recordRejection('missing_or_malformed_signature');
      throw new UnauthorizedException('Invalid signature');
    }

    const rawBody = req.rawBody;
    if (!rawBody) {
      await this.recordRejection('missing_raw_body');
      throw new UnauthorizedException('Raw body missing — signature cannot be verified');
    }

    const expectedHex = createHmac('sha256', secret)
      .update(typeof rawBody === 'string' ? rawBody : rawBody)
      .digest('hex');
    const expected = Buffer.from(`sha256=${expectedHex}`);
    const got = Buffer.from(provided);

    if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
      this.logger.warn('Webhook rejected: HMAC signature mismatch');
      await this.recordRejection('signature_mismatch');
      throw new UnauthorizedException('Invalid signature');
    }

    return true;
  }

  private async recordRejection(reason: string): Promise<void> {
    try {
      await this.events.record(APP_LEVEL_BUSINESS_ID, {
        eventType: 'rejected',
        signatureValid: false,
        summary: reason,
      });
    } catch {
      // Never let observability bubble up over the real 401 reason.
    }
  }
}
