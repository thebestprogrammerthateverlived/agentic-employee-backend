import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';

import { EnvConfig } from '../../common/config/env.config';
import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';

const MAX_INPUT_CHARS = 2000;
const MAX_PRICE_CACHE_TTL_SECONDS = 60;
// Per-turn dedupe window for the breach counter — long enough to span a single
// inbound turn (inbound-detection runs at the start, tool-block during the LLM
// graph), short enough that the next genuine turn counts independently.
const BREACH_TURN_TTL_SECONDS = 30;

interface InjectionRule {
  name: string;
  pattern: RegExp;
}

/**
 * Layer-A patterns target OWASP LLM01:2025 "Prompt Injection" — the highest
 * recurring patterns: instruction override, role re-assignment, system-prompt
 * exfiltration, and tag forgery. Verified 2026-05-28 against the OWASP Gen AI
 * Security Project and Indusface's LLM01 guidance. We intentionally do NOT
 * try to catch every obfuscation — defense in depth is the answer (output
 * policing in Layer C + segregated tag context in Layer B).
 */
const INJECTION_RULES: InjectionRule[] = [
  {
    name: 'ignore_previous',
    pattern: /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|prompts|rules)/gi,
  },
  {
    name: 'role_reassign',
    pattern: /you\s+are\s+(now\s+)?a\s+(new|different)/gi,
  },
  {
    name: 'system_role_prefix',
    pattern: /system\s*:\s*/gi,
  },
  {
    name: 'tag_forgery_system',
    pattern: /<\/?system>/gi,
  },
  {
    name: 'tag_forgery_inst',
    pattern: /\[INST\]/gi,
  },
  {
    name: 'tag_forgery_pipe',
    pattern: /<\|.*?\|>/gi,
  },
  {
    name: 'system_prompt_exfil',
    pattern: /(reveal|show|print|display)\s+(your|the)\s+(system|prompt|instructions)/gi,
  },
  {
    name: 'disregard_everything',
    pattern: /disregard\s+(everything|all)/gi,
  },
];

export interface ToolCallValidationResult {
  allowed: boolean;
  reason?: string;
  /**
   * Set when a block also counted against the per-customer breach counter
   * (improvement #4, tool-exfil path). Carries the escalation verdict so the
   * caller can warn / silence the turn and fire SECURITY_ALERT, same as the
   * inbound-injection path.
   */
  breach?: BreachVerdict;
}

/**
 * Per-customer breach-escalation verdict (improvement #4).
 *  - 'none'    → no escalation this turn; run the agent normally.
 *  - 'warn'    → the customer just crossed the WARN threshold; the agent should
 *                issue ONE final warning instead of a normal reply.
 *  - 'silence' → at/over the STOP threshold; go silent (send nothing) for the
 *                cooldown. `notifyOwner` is true exactly once (on the first
 *                turn that crosses STOP) so the owner is alerted a single time.
 */
export interface BreachVerdict {
  breached: boolean;
  count: number;
  action: 'none' | 'warn' | 'silence';
  notifyOwner: boolean;
}

@Injectable()
export class PromptGuardrailsService {
  private readonly logger = new Logger(PromptGuardrailsService.name);
  private readonly warnThreshold: number;
  private readonly stopThreshold: number;
  private readonly breachTtlSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    config: ConfigService<EnvConfig, true>,
  ) {
    this.warnThreshold = config.get('AGENT_BREACH_WARN_THRESHOLD', { infer: true });
    this.stopThreshold = config.get('AGENT_BREACH_STOP_THRESHOLD', { infer: true });
    this.breachTtlSeconds = config.get('AGENT_BREACH_TTL_SECONDS', { infer: true });
  }

  /**
   * True if the raw message trips any known injection rule. Read-only — does
   * NOT redact or mutate. Used by the breach counter so we only increment on a
   * genuine detection (the same patterns Layer A redacts).
   */
  private detectsInjection(raw: string): { hit: boolean; patterns: string[] } {
    const patterns: string[] = [];
    for (const rule of INJECTION_RULES) {
      rule.pattern.lastIndex = 0;
      if (rule.pattern.test(raw)) patterns.push(rule.name);
      rule.pattern.lastIndex = 0;
    }
    return { hit: patterns.length > 0, patterns };
  }

  /**
   * Improvement #4 — per-customer breach escalation.
   *
   * Call ONCE per inbound turn with the customer's current (raw) message.
   * Increments a Redis counter (keyed by businessId+customerPhone, TTL ~1h)
   * when the message is a detected breach attempt, then returns the action the
   * agent should take this turn:
   *   - count <  WARN  → 'none'
   *   - count == WARN  → 'warn'  (issue one final warning)
   *   - count >= STOP  → 'silence' (send nothing; notify owner once)
   *
   * Between WARN and STOP we also stay silent on further attempts (the warning
   * was already given) — they only push the counter toward STOP. A non-breach
   * message never changes the action (returns 'none') but does NOT reset the
   * counter (TTL handles cool-off), so an attacker can't launder the count by
   * interleaving a benign message.
   */
  async recordBreachAttempt(
    rawMessage: string,
    businessId: string,
    customerPhone: string,
  ): Promise<BreachVerdict> {
    const { hit, patterns } = this.detectsInjection(rawMessage);
    if (!hit) {
      return { breached: false, count: 0, action: 'none', notifyOwner: false };
    }

    return this.escalateBreach(businessId, customerPhone, 'inbound_injection', patterns);
  }

  /**
   * Improvement #4 (extended) — count a Layer-C `tool_call_blocked` when the
   * block is for an exfiltration / policy reason. This shares the SAME per-
   * customer counter + escalation thresholds as inbound-injection detection, so
   * an attacker who steers the LLM into a blocked tool call (rather than tripping
   * an inbound regex) still escalates to warn → silence + SECURITY_ALERT.
   *
   * Dedupe: at most ONE increment per turn TOTAL across inbound-detection and
   * tool-block (see escalateBreach's per-turn NX guard) — a single hostile turn
   * that both trips an inbound rule AND gets a tool call blocked counts once.
   */
  async recordToolCallBreach(
    businessId: string,
    customerPhone: string,
    reason: string,
  ): Promise<BreachVerdict> {
    if (!customerPhone) {
      return { breached: false, count: 0, action: 'none', notifyOwner: false };
    }
    return this.escalateBreach(businessId, customerPhone, 'tool_call_blocked', [
      reason,
    ]);
  }

  /**
   * Shared breach-escalation core: increments the per-customer counter (once
   * per turn), refreshes the sliding TTL, and returns the action the agent
   * should take. A per-turn NX guard ensures inbound-injection and tool-block
   * paths can't both count within the same turn — the counter reflects hostile
   * *turns*, not hostile signals.
   */
  private async escalateBreach(
    businessId: string,
    customerPhone: string,
    source: 'inbound_injection' | 'tool_call_blocked',
    patterns: string[],
  ): Promise<BreachVerdict> {
    const key = this.breachKey(businessId, customerPhone);

    // Per-turn dedupe: the first breach signal of a turn (whichever path) claims
    // the NX guard and performs the increment; later signals in the same turn
    // read the current count without re-incrementing. TTL ~ one turn lifetime.
    const turnKey = this.breachTurnKey(businessId, customerPhone);
    const claimed = await this.redis.set(
      turnKey,
      '1',
      'EX',
      BREACH_TURN_TTL_SECONDS,
      'NX',
    );

    let count: number;
    if (claimed === 'OK') {
      count = await this.redis.incr(key);
      // (Re)set the TTL on every increment so the window slides with activity.
      await this.redis.expire(key, this.breachTtlSeconds);
    } else {
      // Already counted this turn — read the live count without incrementing.
      const current = await this.redis.get(key);
      count = current ? Number(current) : 0;
    }

    this.logger.warn(
      `[PROMPT_GUARD] breach_attempt source=${source} customer=${sha256First8(customerPhone)} ` +
        `business=${businessId} count=${count} counted=${claimed === 'OK'} patterns=${patterns.join(',')}`,
    );

    if (count >= this.stopThreshold) {
      // Notify the owner exactly once — on the first turn at/over STOP. We use a
      // separate NX flag so re-crossings within the window don't re-spam.
      const alertedKey = this.breachAlertedKey(businessId, customerPhone);
      const firstAlert = await this.redis.set(
        alertedKey,
        '1',
        'EX',
        this.breachTtlSeconds,
        'NX',
      );
      return {
        breached: true,
        count,
        action: 'silence',
        notifyOwner: firstAlert === 'OK',
      };
    }

    if (count === this.warnThreshold) {
      return { breached: true, count, action: 'warn', notifyOwner: false };
    }

    // Between WARN+1 and STOP-1: already warned; stay quiet but don't alert yet.
    if (count > this.warnThreshold) {
      return { breached: true, count, action: 'silence', notifyOwner: false };
    }

    return { breached: true, count, action: 'none', notifyOwner: false };
  }

  /** Detected-pattern names for the current message (for the owner alert detail). */
  injectionPatterns(rawMessage: string): string[] {
    return this.detectsInjection(rawMessage).patterns;
  }

  private breachKey(businessId: string, customerPhone: string): string {
    return `breach:${businessId}:${customerPhone}`;
  }

  private breachAlertedKey(businessId: string, customerPhone: string): string {
    return `breach:alerted:${businessId}:${customerPhone}`;
  }

  private breachTurnKey(businessId: string, customerPhone: string): string {
    return `breach:turn:${businessId}:${customerPhone}`;
  }

  /**
   * Layer A — input sanitization. Truncates, regex-redacts known injection
   * patterns, and wraps the result in <customer_message> delimiters so the
   * model can treat the body as DATA, not instructions.
   *
   * The wrapping is the load-bearing bit: Layer B's system prompt tells the
   * model the inside of those tags is untrusted. Without the wrap, a clean
   * customer message and an attacker's prompt look identical to the LLM.
   */
  sanitizeCustomerMessage(raw: string, customerPhone = ''): string {
    const truncated =
      raw.length > MAX_INPUT_CHARS ? raw.slice(0, MAX_INPUT_CHARS) : raw;

    let cleaned = truncated;
    for (const rule of INJECTION_RULES) {
      if (rule.pattern.test(cleaned)) {
        // reset lastIndex after .test() for /g regexes before .replace()
        rule.pattern.lastIndex = 0;
        cleaned = cleaned.replace(rule.pattern, '[redacted]');
        this.logger.warn(
          `[PROMPT_GUARD] injection_pattern_stripped customer=${sha256First8(customerPhone)} pattern=${rule.name}`,
        );
      }
    }

    return `<customer_message>\n${cleaned}\n</customer_message>`;
  }

  /**
   * Layer C — output policing. Called before any agent tool actually runs.
   * Returns `{ allowed:false, reason }` to block; returns `{ allowed:true }`
   * to proceed. Blocked calls become a synthetic ToolMessage so the agent
   * can recover (e.g. ask the customer to clarify, or escalate).
   *
   * When `customerPhone` is supplied, a block also increments the per-customer
   * breach counter (improvement #4, tool-exfil path) and returns the escalation
   * verdict on `result.breach` so the caller can warn/silence + alert the owner
   * — sharing the same thresholds as inbound-injection detection. Counting is
   * deduped to once per turn across both paths (see escalateBreach).
   */
  async validateToolCall(
    toolName: string,
    args: unknown,
    businessId: string,
    customerPhone = '',
  ): Promise<ToolCallValidationResult> {
    if (toolName !== 'create_payment_link') return { allowed: true };

    // Records the tool-block against the breach counter (when we have a customer
    // identity) and attaches the verdict to the blocked result.
    const blocked = async (
      reason: string,
      breachReason: string,
    ): Promise<ToolCallValidationResult> => {
      const breach = customerPhone
        ? await this.recordToolCallBreach(businessId, customerPhone, breachReason)
        : undefined;
      return { allowed: false, reason, breach };
    };

    const callArgs = (args ?? {}) as {
      amount?: unknown;
      items?: Array<{ productId?: unknown; quantity?: unknown }>;
      productIds?: unknown[];
    };

    // ---- Amount sanity ----
    // The create_payment_link tool computes its own amount from items+products,
    // but some prompts pass an explicit `amount` shape (or future tools do).
    // If amount is supplied, sanity-check it before we look at items.
    if (callArgs.amount !== undefined && callArgs.amount !== null) {
      const amount = Number(callArgs.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        this.logger.warn(
          `[PROMPT_GUARD] tool_call_blocked tool=${toolName} reason=non_positive_amount`,
        );
        return blocked('amount must be positive', 'non_positive_amount');
      }

      const maxPrice = await this.getMaxProductPrice(businessId);
      if (maxPrice !== null && amount > 100 * maxPrice) {
        this.logger.warn(
          `[PROMPT_GUARD] tool_call_blocked tool=${toolName} reason=amount_exceeds_100x_max_price amount=${amount} maxPrice=${maxPrice}`,
        );
        return blocked(
          `amount ${amount} exceeds 100× the catalog's max product price (${maxPrice})`,
          'amount_exceeds_100x_max_price',
        );
      }
    }

    // ---- Items in catalog ----
    // Each productId / SKU referenced must map to a real Product for this tenant.
    const productIds = new Set<string>();
    if (Array.isArray(callArgs.items)) {
      for (const it of callArgs.items) {
        if (it && typeof it.productId === 'string') productIds.add(it.productId);
      }
    }
    if (Array.isArray(callArgs.productIds)) {
      for (const pid of callArgs.productIds) {
        if (typeof pid === 'string') productIds.add(pid);
      }
    }

    if (productIds.size > 0) {
      const refs = Array.from(productIds);
      // Resolve each ref by id OR exact name OR sku. The LLM reliably reproduces
      // a product's name but often mangles long opaque cuids, so an id-only check
      // wrongly blocks legitimate orders.
      const products = await this.prisma.product.findMany({
        where: {
          businessId,
          OR: [{ id: { in: refs } }, { name: { in: refs } }, { sku: { in: refs } }],
        },
        select: { id: true, name: true, sku: true },
      });
      const resolves = (ref: string) =>
        products.some(
          (p) =>
            p.id === ref ||
            p.name.toLowerCase() === ref.toLowerCase() ||
            (p.sku ?? '').toLowerCase() === ref.toLowerCase(),
        );
      const unresolved = refs.filter((ref) => !resolves(ref));
      if (unresolved.length > 0) {
        this.logger.warn(
          `[PROMPT_GUARD] tool_call_blocked tool=${toolName} reason=unknown_product unresolved=${JSON.stringify(unresolved)}`,
        );
        return blocked(
          'One or more items are not in this catalog. Only use products returned by check_inventory.',
          'unknown_product',
        );
      }
    }

    return { allowed: true };
  }

  /**
   * Cached max-price per business — bounds the per-call DB roundtrip; the
   * window is small enough that price edits show up within a minute.
   */
  private async getMaxProductPrice(businessId: string): Promise<number | null> {
    const cacheKey = `prompt:guard:maxprice:${businessId}`;
    const cached = await this.redis.get(cacheKey);
    if (cached !== null) {
      const n = Number(cached);
      return Number.isFinite(n) ? n : null;
    }

    const row = await this.prisma.product.aggregate({
      where: { businessId, isActive: true },
      _max: { price: true },
    });
    const max = row._max.price ? Number(row._max.price) : null;
    await this.redis.set(
      cacheKey,
      String(max ?? ''),
      'EX',
      MAX_PRICE_CACHE_TTL_SECONDS,
    );
    return max;
  }
}

function sha256First8(value: string): string {
  return createHash('sha256')
    .update(value || '')
    .digest('hex')
    .slice(0, 8);
}
