import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { OpenSessionDto, WidgetMessageDto } from './dto/widget.dto';
import { WidgetService } from './widget.service';
import { WidgetSessionService } from './widget-session.service';

/**
 * Public widget API. No seller JWT anywhere — these routes are called by a
 * stranger's browser on a merchant's website.
 *
 * Two things stand between this and abuse, and neither is the embed key:
 *   1. the seller's origin allowlist (WidgetSessionService), and
 *   2. the two rate ceilings (WidgetRateLimitService).
 *
 * CORS for `/widget/*` reflects whatever origin asks, with credentials OFF (see
 * main.ts). That is intentional and is not a hole: reflecting an origin only
 * lets a browser *read a response it was already going to get*, and the handler
 * refuses any origin the seller didn't list. Credentials stay off so no cookie
 * of ours is ever attached — the session travels as a bearer token instead.
 */
@Controller('widget')
export class WidgetController {
  constructor(
    private readonly sessions: WidgetSessionService,
    private readonly widget: WidgetService,
  ) {}

  /** Open (or resume) a visitor session. Called once when the widget mounts. */
  @Post('session')
  @HttpCode(HttpStatus.OK)
  openSession(@Body() dto: OpenSessionDto, @Headers('origin') origin?: string) {
    return this.sessions.openSession({
      embedKey: dto.embedKey,
      origin,
      requestedVisitorId: dto.visitorId,
    });
  }

  /** Previous turns for a returning visitor. */
  @Get('history')
  async history(
    @Headers('authorization') authorization?: string,
    @Headers('origin') origin?: string,
    @Query('limit') limit?: string,
  ) {
    const claims = await this.sessions.verify(authorization, origin);
    const take = Math.min(Math.max(Number(limit) || 30, 1), 100);
    return this.widget.getHistory(claims.businessId, claims.visitorId, take);
  }

  /**
   * Send a message and stream the reply back as Server-Sent Events.
   *
   * Streaming rather than a plain JSON response because an agent turn takes
   * several seconds — it may look up stock, check an order, or build a product
   * menu — and a person is sitting watching it. The `status` event lets the
   * widget show "thinking…" immediately instead of a frozen bubble.
   *
   * The reply itself arrives whole, not token by token: the agent's answer is
   * assembled after its tool calls resolve, so there is nothing to emit early.
   * The event contract is designed so token streaming can be added later as
   * extra `delta` events without the client changing.
   *
   * We write to the raw socket, so Fastify's own header handling is bypassed —
   * hence copying `reply.getHeaders()` across, which is where the CORS headers
   * added by the plugin's hook live. Dropping them would make every response
   * unreadable to the browser that asked for it.
   */
  @Post('message')
  async message(
    @Body() dto: WidgetMessageDto,
    @Res() reply: FastifyReply,
    @Headers('authorization') authorization?: string,
    @Headers('origin') origin?: string,
  ): Promise<void> {
    // Verify BEFORE opening the stream: an auth failure should be an ordinary
    // 401/403 the client can read, not an error event inside a 200 response.
    const claims = await this.sessions.verify(authorization, origin);

    const raw = reply.raw;
    // Carry over whatever Fastify has already staged — critically the CORS
    // headers the plugin's hook added, without which the browser that asked for
    // this stream cannot read a byte of it.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) raw.setHeader(name, value as string | number | string[]);
    }
    raw.writeHead(HttpStatus.OK, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Tells nginx-style proxies not to buffer the stream into one blob, which
      // would defeat the point of streaming.
      'X-Accel-Buffering': 'no',
    });

    const send = (event: string, data: unknown): void => {
      if (raw.writableEnded) return;
      raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send('status', { stage: 'thinking' });

    try {
      const result = await this.widget.handleMessage({
        businessId: claims.businessId,
        visitorId: claims.visitorId,
        text: dto.text,
      });
      for (const message of result.replies) send('message', message);
      send('done', { conversationId: result.conversationId, degraded: result.degraded });
    } catch (err) {
      // The stream already has a 200 header, so an exception filter can't help
      // here — the failure has to travel as an event.
      const message = err instanceof Error ? err.message : 'Unknown error';
      send('error', { message: 'Something went wrong. Please try again.' });
      // Full detail stays server-side; the visitor is on someone else's site.
      // eslint-disable-next-line no-console
      console.error(`[widget ${claims.businessId}] turn failed: ${message}`);
    } finally {
      if (!raw.writableEnded) raw.end();
    }
  }
}
