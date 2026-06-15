import { tool } from '@langchain/core/tools';
// import { createChatModel } from '../../common/llm.factory';
// import { HumanMessage } from '@langchain/core/messages';
import { z } from 'zod';

import type { RefundsService } from '../../refunds/refunds.service';

interface RefundToolContext {
  businessId: string;
  conversationId: string;
  customerPhone: string;
}

/**
 * Step 1 — agent decides this customer has a refund concern. Creates a
 * RefundRequest row in TRIAGING status so subsequent steps (image, proposal)
 * have an id to attach to. The agent provides the order_id from the resolved
 * refund context (system prompt has it).
 */
export function createStartRefundTriageTool(
  refunds: RefundsService,
  ctx: RefundToolContext,
) {
  return tool(
    async ({ order_id, customer_reason }) => {
      try {
        const r = await refunds.createTriage(
          ctx.businessId,
          order_id,
          ctx.conversationId,
          customer_reason,
        );
        return JSON.stringify({ refund_request_id: r.id, status: r.status });
      } catch (err) {
        return JSON.stringify({ error: (err as Error).message });
      }
    },
    {
      name: 'start_refund_triage',
      description:
        'Open a refund triage record on a paid order. Call this once you have confirmed the order id and have a customer-stated reason (returns refund_request_id).',
      schema: z.object({
        order_id: z.string().describe('Order ID from the refund context'),
        customer_reason: z
          .string()
          .min(3)
          .describe("Brief paraphrase of why the customer wants a refund"),
      }),
    },
  );
}

/**
 * Step 2 — sentinel tool that tells the agent its next reply should ask the
 * customer to send a photo of the issue. No DB side-effect; serves as an
 * explicit step in the LLM's plan.
 */
export function createRequestProofImageTool() {
  return tool(
    async ({ refund_request_id }) => {
      return JSON.stringify({
        refund_request_id,
        ask_customer_for_image: true,
        instructions:
          'Reply to the customer asking them to send a clear photo of the damaged / wrong / missing item.',
      });
    },
    {
      name: 'request_proof_image',
      description:
        "Mark that the agent now needs a photo of the issue. The agent's NEXT reply should politely ask the customer to send a photo.",
      schema: z.object({
        refund_request_id: z.string(),
      }),
    },
  );
}

/**
 * Step 3 — record the proof image and escalate to the business owner for
 * manual review. AI image analysis is disabled (Haiku 4.5 is text-only);
 * will be re-enabled when a vision-capable model is configured.
 */
export function createAnalyzeProofImageTool(
  refunds: RefundsService,
  _ctx: RefundToolContext,
) {
  return tool(
    async ({ refund_request_id, image_url }) => {
      try {
        await refunds.recordProofImage(refund_request_id, image_url);
        return JSON.stringify({
          description: 'Image saved. The business owner will review it manually.',
          classification: 'OWNER_REVIEW',
          escalated: true,
        });
      } catch (err) {
        return JSON.stringify({
          description: 'Failed to save image — proceeding without proof.',
          classification: 'UNKNOWN',
          error: (err as Error).message,
        });
      }
    },
    {
      name: 'analyze_proof_image',
      description:
        "Record a proof photo the customer sent and escalate to the business owner for review. Call this once for each image_url attached to the conversation's most recent customer message.",
      schema: z.object({
        refund_request_id: z.string(),
        image_url: z.string(),
      }),
    },
  );
}

// --- COMMENTED OUT: AI image analysis (requires vision-capable model) ---
// When re-enabling, switch to a multimodal model (e.g. Claude 3.5 Sonnet)
// and uncomment the imports at the top of this file.
//
// export function createAnalyzeProofImageTool_Vision(
//   refunds: RefundsService,
//   _ctx: RefundToolContext,
// ) {
//   return tool(
//     async ({ refund_request_id, image_url }) => {
//       if (!process.env.AWS_BEARER_TOKEN_BEDROCK) {
//         return JSON.stringify({
//           description: 'Image analysis skipped — Bedrock not configured.',
//           classification: 'UNKNOWN',
//         });
//       }
//       try {
//         let dataUrl = image_url;
//         if (!image_url.startsWith('data:')) {
//           const r = await fetch(image_url, { signal: AbortSignal.timeout(15_000) });
//           if (!r.ok) throw new Error(`Image fetch failed (${r.status})`);
//           const buf = Buffer.from(await r.arrayBuffer());
//           const mime = r.headers.get('content-type') ?? 'image/jpeg';
//           dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
//         }
//         const llm = createChatModel({ temperature: 0.2, maxTokens: 256 });
//         const out = await llm.invoke([
//           new HumanMessage({
//             content: [
//               { type: 'text', text: 'You are a refund-triage assistant. Look at this customer proof photo and reply with ONE short JSON object: { "description": "<1-2 sentence visual summary>", "classification": "DAMAGED|WRONG_ITEM|UNRELATED|UNCLEAR" }.' },
//               { type: 'image_url', image_url: { url: dataUrl } },
//             ],
//           }),
//         ]);
//         const raw = typeof out.content === 'string' ? out.content : JSON.stringify(out.content);
//         let description = raw.trim();
//         let classification: string = 'UNCLEAR';
//         const jsonMatch = raw.match(/\{[\s\S]*\}/);
//         if (jsonMatch) {
//           try {
//             const parsed = JSON.parse(jsonMatch[0]);
//             description = parsed.description ?? description;
//             if (parsed.classification) classification = parsed.classification;
//           } catch { /* keep raw */ }
//         }
//         await refunds.recordProofImage(refund_request_id, image_url, description);
//         return JSON.stringify({ description, classification });
//       } catch (err) {
//         return JSON.stringify({ description: 'Image analysis failed.', classification: 'UNKNOWN', error: (err as Error).message });
//       }
//     },
//     { name: 'analyze_proof_image', description: "Analyse proof photo with vision model.", schema: z.object({ refund_request_id: z.string(), image_url: z.string() }) },
//   );
// }

/**
 * Step 4 — propose a refund outcome and notify the owner. The agent should
 * have either analysed a proof image OR collected enough verbal context to
 * propose with reasoning.
 */
export function createProposeRefundTool(refunds: RefundsService) {
  return tool(
    async ({ refund_request_id, type, amount, items, reasoning }) => {
      try {
        await refunds.proposeOutcome(refund_request_id, {
          type: type as 'FULL_REFUND' | 'PARTIAL_REFUND' | 'REPLACEMENT' | 'ESCALATE_NO_PROPOSAL',
          amount,
          items,
          reasoning,
        });
        return JSON.stringify({
          ok: true,
          message:
            "Owner notified. Tell the customer the request is being reviewed and they'll get an update shortly.",
        });
      } catch (err) {
        return JSON.stringify({ ok: false, error: (err as Error).message });
      }
    },
    {
      name: 'propose_refund',
      description:
        'Propose a refund outcome on a triage record and notify the owner. Use ESCALATE_NO_PROPOSAL for SERVICES businesses with non-refundable items where the owner should decide from scratch.',
      schema: z.object({
        refund_request_id: z.string(),
        type: z.enum([
          'FULL_REFUND',
          'PARTIAL_REFUND',
          'REPLACEMENT',
          'ESCALATE_NO_PROPOSAL',
        ]),
        // .min(0)/.min(1) not .positive(): Gemini function-calling rejects the
        // `exclusiveMinimum` keyword that Zod .positive() emits.
        amount: z.number().min(0).optional().describe('Refund amount (> 0)'),
        items: z
          .array(
            z.object({
              productId: z.string(),
              quantity: z.number().int().min(1).optional(),
            }),
          )
          .optional(),
        reasoning: z.string().min(3),
      }),
    },
  );
}
