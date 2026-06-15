import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ShipmentDeliveredQueue } from './queues/shipment-delivered.queue';
import { EasyshipProvider } from './providers/easyship.provider';
import { TerminalProvider } from './providers/terminal.provider';
import { ShippingService } from './shipping.service';

/**
 * Shipping provider webhooks. Verify per-provider signature against the raw
 * body (HMAC-SHA512 for Terminal, HS256 JWT for Easyship), parse to a
 * TrackingUpdate, persist + dedup via ShippingService, and (on first
 * DELIVERED transition only) enqueue a `shipment.delivered` job for the
 * worker to notify the customer + owner.
 *
 * Always returns 200 quickly — the queue handles slow side effects so the
 * provider doesn't retry on async failures.
 *
 * Raw body is provided globally by `fastify-raw-body` (see main.ts). Each
 * route reads `req.rawBody` for the signature check.
 */
@Controller('webhook/shipping')
export class ShippingWebhookController {
  private readonly logger = new Logger(ShippingWebhookController.name);

  constructor(
    private readonly terminal: TerminalProvider,
    private readonly easyship: EasyshipProvider,
    private readonly shipping: ShippingService,
    private readonly delivered: ShipmentDeliveredQueue,
  ) {}

  @Post('terminal')
  @HttpCode(HttpStatus.OK)
  async handleTerminal(
    @Req() req: FastifyRequest & { rawBody?: string | Buffer },
    @Headers() headers: Record<string, string | string[] | undefined>,
  ): Promise<{ received: boolean }> {
    const raw = toBuffer(req.rawBody);
    if (!this.terminal.verifyWebhookSignature(headers, raw)) {
      throw new UnauthorizedException('Invalid Terminal Africa webhook signature');
    }
    const update = this.terminal.parseWebhook(raw);
    const result = await this.shipping.recordWebhookUpdate('terminal', update);
    if (result.firstDelivery && result.shipmentId) {
      await this.delivered.enqueue({ shipmentId: result.shipmentId });
      this.logger.log(`shipment.delivered enqueued for ${result.shipmentId}`);
    }
    return { received: true };
  }

  @Post('easyship')
  @HttpCode(HttpStatus.OK)
  async handleEasyship(
    @Req() req: FastifyRequest & { rawBody?: string | Buffer },
    @Headers() headers: Record<string, string | string[] | undefined>,
  ): Promise<{ received: boolean }> {
    const raw = toBuffer(req.rawBody);
    if (!this.easyship.verifyWebhookSignature(headers, raw)) {
      throw new UnauthorizedException('Invalid Easyship webhook signature');
    }
    const update = this.easyship.parseWebhook(raw);
    const result = await this.shipping.recordWebhookUpdate('easyship', update);
    if (result.firstDelivery && result.shipmentId) {
      await this.delivered.enqueue({ shipmentId: result.shipmentId });
      this.logger.log(`shipment.delivered enqueued for ${result.shipmentId}`);
    }
    return { received: true };
  }
}

function toBuffer(raw: string | Buffer | undefined): Buffer {
  if (!raw) return Buffer.alloc(0);
  if (Buffer.isBuffer(raw)) return raw;
  return Buffer.from(raw, 'utf8');
}
