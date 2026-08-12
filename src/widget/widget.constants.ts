/**
 * Tunables for the website widget. Grouped here so the abuse story is readable
 * in one place rather than scattered across three services.
 *
 * The threat model is not a hacker — it's a crawler or a bored visitor sitting
 * on a public page and sending thousands of messages, each of which costs the
 * seller real money at Bedrock. Every limit below exists to make sure a seller
 * cannot be billed into a hole by traffic they didn't ask for.
 */

/** How long a widget session token is good for. Refreshed silently by the client. */
export const SESSION_TTL_SECONDS = 30 * 60;

/** Per-visitor burst limit. Generous for a human, useless for a script. */
export const VISITOR_MESSAGES_PER_WINDOW = 20;
export const VISITOR_WINDOW_SECONDS = 5 * 60;

/**
 * Per-business daily ceiling across ALL widget visitors. This is the seller's
 * budget guard: once it's hit the widget degrades to a polite "leave a message"
 * rather than going silent or continuing to spend (the "degrade, never die"
 * rule from the pricing design).
 */
export const BUSINESS_MESSAGES_PER_DAY = 500;

/** Longest single message we'll accept. Anything longer is not a real question. */
export const MAX_MESSAGE_CHARS = 2000;

/** Prefix for the public embed key. Identifies, does not authorise. */
export const EMBED_KEY_PREFIX = 'wgt_';

/** Prefix for the anonymous visitor id we mint and the browser stores. */
export const VISITOR_ID_PREFIX = 'vis_';

export const redisKeys = {
  visitorRate: (businessId: string, visitorId: string): string =>
    `widget:rate:v:${businessId}:${visitorId}`,
  businessDaily: (businessId: string, yyyymmdd: string): string =>
    `widget:rate:b:${businessId}:${yyyymmdd}`,
};

/** What the widget says when the seller's daily budget is exhausted. */
export const BUDGET_EXHAUSTED_TEXT =
  "I've hit my limit for today, so I can't reply right now — but the team still can. " +
  'Leave your question with your email or phone number and someone will get back to you.';
