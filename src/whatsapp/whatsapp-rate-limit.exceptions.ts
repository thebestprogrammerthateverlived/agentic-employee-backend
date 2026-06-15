import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Per-tenant cap: more than `WA_TENANT_PER_MINUTE` outbound sends within the
 * current wall-clock minute. Caller may queue + retry.
 */
export class WhatsappRateLimitedException extends HttpException {
  constructor(message = 'WhatsApp tenant send rate limit exceeded') {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/**
 * Per-(tenant, customer) cooldown: a previous send to the same customer landed
 * within the last `WA_PAIR_COOLDOWN_SECONDS`. Almost always indicates a duplicate
 * send loop in the caller — we re-throw immediately so the caller can fix or skip.
 */
export class WhatsappPairCooldownException extends HttpException {
  constructor(message = 'WhatsApp pair cooldown active — too many sends to the same customer too quickly') {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
  }
}
