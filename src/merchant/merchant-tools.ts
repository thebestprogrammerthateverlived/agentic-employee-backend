import { tool } from '@langchain/core/tools';
import type { StructuredToolInterface } from '@langchain/core/tools';

import { CAPABILITIES, toolNameFor } from './capabilities';
import type { MerchantActionService, MerchantCallContext } from './merchant-action.service';

/**
 * Builds the agent's toolset for one business from its connected capabilities.
 *
 * This is the piece that makes the platform domain-agnostic in practice. The
 * agent has no compiled-in knowledge of what any particular merchant can do —
 * it gets whatever that merchant wired up, described in the fixed vocabulary of
 * `capabilities.ts`. A shoe shop on WooCommerce and a support desk on a bespoke
 * backend produce different toolsets from the same code path.
 *
 * See `docs/web-widget-and-actions-design.md` §1.3: the conversation engine is
 * domain-free, the *domain pack* is swappable. This function is the swap.
 */
export async function buildMerchantTools(
  merchant: MerchantActionService,
  ctx: MerchantCallContext,
): Promise<StructuredToolInterface[]> {
  const enabled = await merchant.enabledCapabilities(ctx.businessId);
  if (!enabled.length) return [];

  const enabledSet = new Set(enabled);

  return CAPABILITIES.filter((spec) => enabledSet.has(spec.name)).map((spec) =>
    tool(
      async (args: Record<string, unknown>) => {
        const result = await merchant.invoke(spec.name, args ?? {}, ctx);
        // Tool results go back to the model as strings. A failure is returned
        // as data rather than thrown so the agent can say something useful —
        // an exception here would surface to the customer as a dead
        // conversation instead of "I can't check that right now".
        if (!result.ok) return JSON.stringify({ ok: false, message: result.reason });
        return JSON.stringify({ ok: true, result: result.data });
      },
      {
        name: toolNameFor(spec.name),
        description: spec.mutates
          ? `${spec.description} This CHANGES something on the shop — confirm with the customer in plain words first.`
          : spec.description,
        schema: spec.input,
      },
    ),
  );
}
