import { Inject, Injectable, Logger } from '@nestjs/common';
import { createChatModel } from '../../common/llm.factory';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { END, START, StateGraph, Annotation } from '@langchain/langgraph';

import { InventoryService } from '../../inventory/inventory.service';
import {
  INVENTORY_SOURCE,
  InventorySource,
} from '../../inventory/interfaces/inventory-source.interface';
import {
  buildExternalModeWriteReply,
  buildStockAgentSystemPrompt,
  wrapOwnerMessage,
} from './stock-agent.prompts';
import {
  ParsedOperation,
  ParsedStockCommand,
  STOCK_INTENTS,
  isMutationIntent,
} from './dto/parsed-stock-command';

export type InventoryMode = 'MANAGED' | 'EXTERNAL_GOOGLE_SHEETS';

/**
 * Resolved op = a parsed op that's been matched against the inventory source.
 * For ADD there's no existing product, just a new row to create.
 */
export interface ResolvedOperation {
  parsed: ParsedOperation;
  /** Existing product (UPDATE/REMOVE/SET_STOCK/ADJUST_STOCK), or null for ADD. */
  product:
    | {
        id: string;
        name: string;
        currentStock: number;
        currentPrice: number;
      }
    | null;
  /** What the diff will look like, surfaced in the review list. */
  preview: string;
  /** Destructive ops (SET_STOCK to 0, REMOVE, SET that drops to 0) get extra friction. */
  destructive: boolean;
  /** If the ref matched zero or multiple rows, the apply step refuses. */
  unresolved?: 'NOT_FOUND' | 'AMBIGUOUS';
  /** Ambiguous match candidates, for the clarification reply. */
  ambiguousCandidates?: Array<{ id: string; name: string }>;
}

export interface StockAgentInput {
  businessId: string;
  businessName: string;
  inventoryMode: InventoryMode;
  googleSheetId: string | null;
  ownerPhone: string;
  message: string;
  /** Loaded from Redis: pending review-list operations awaiting CONFIRM/CANCEL. */
  pendingReview: ResolvedOperation[] | null;
}

export interface StockAgentResult {
  /** WhatsApp text reply for the owner. */
  reply: string;
  /** New pending review list to persist (null clears it). */
  newPending: ResolvedOperation[] | null;
}

interface GraphState {
  input: StockAgentInput;
  parsed: ParsedStockCommand | null;
  resolved: ResolvedOperation[];
  reply: string;
  newPending: ResolvedOperation[] | null;
  shortCircuit: boolean;
}

const GraphAnnotation = Annotation.Root({
  input: Annotation<StockAgentInput>(),
  parsed: Annotation<ParsedStockCommand | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  resolved: Annotation<ResolvedOperation[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  reply: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => '',
  }),
  newPending: Annotation<ResolvedOperation[] | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  shortCircuit: Annotation<boolean>({
    reducer: (_prev, next) => next,
    default: () => false,
  }),
});

@Injectable()
export class StockAgentGraphService {
  private readonly logger = new Logger(StockAgentGraphService.name);

  constructor(
    @Inject(INVENTORY_SOURCE) private readonly inventorySource: InventorySource,
    private readonly inventoryService: InventoryService,
  ) {}

  async run(input: StockAgentInput): Promise<StockAgentResult> {
    const graph = this.buildGraph();
    const result = (await graph.invoke({ input })) as GraphState;
    return { reply: result.reply, newPending: result.newPending };
  }

  // -----------------------------------------------------------------------
  // Graph wiring
  // -----------------------------------------------------------------------

  private buildGraph() {
    return new StateGraph(GraphAnnotation)
      .addNode('classify_intent', this.classifyIntentNode.bind(this))
      .addNode('route_by_mode', this.routeByModeNode.bind(this))
      .addNode('handle_pending', this.handlePendingNode.bind(this))
      .addNode('build_review', this.buildReviewNode.bind(this))
      .addNode('apply_pending', this.applyPendingNode.bind(this))
      .addNode('query_inventory', this.queryInventoryNode.bind(this))
      .addNode('respond_clarify', this.respondClarifyNode.bind(this))
      .addEdge(START, 'classify_intent')
      .addConditionalEdges('classify_intent', this.afterClassify.bind(this), [
        'handle_pending',
        'route_by_mode',
        'query_inventory',
        'respond_clarify',
      ])
      .addConditionalEdges('route_by_mode', this.afterRoute.bind(this), [
        'build_review',
        END,
      ])
      .addConditionalEdges('handle_pending', this.afterPending.bind(this), [
        'apply_pending',
        END,
      ])
      .addEdge('build_review', END)
      .addEdge('apply_pending', END)
      .addEdge('query_inventory', END)
      .addEdge('respond_clarify', END)
      .compile();
  }

  // -----------------------------------------------------------------------
  // Node: classify_intent — single fast-model call, strict JSON output
  // -----------------------------------------------------------------------

  private async classifyIntentNode(state: GraphState): Promise<Partial<GraphState>> {
    const { input } = state;
    const categories = await this.safeGetCategories(input.businessId);

    const llm = this.makeFastLlm();
    const systemPrompt = buildStockAgentSystemPrompt({
      businessName: input.businessName,
      hasPendingReview: !!input.pendingReview && input.pendingReview.length > 0,
      productCategories: categories,
    });

    let parsed: ParsedStockCommand | null = null;
    try {
      const messages = [
        new SystemMessage(systemPrompt),
        new HumanMessage(wrapOwnerMessage(input.message)),
      ];
      const response = await llm.invoke(messages);
      const raw =
        typeof response.content === 'string'
          ? response.content
          : JSON.stringify(response.content);
      parsed = this.safeParseJson(raw);
    } catch (err) {
      this.logger.warn(
        `Stock-agent classify failed for ${input.businessId}: ${(err as Error).message}`,
      );
    }

    if (!parsed) {
      // Fall back to a safe OTHER — the respond_clarify node will ask once.
      parsed = {
        intent: 'OTHER',
        operations: [],
        clarification:
          "I didn't catch that. You can say things like \"sold 3 red shirts\", \"restock samba 20\", or \"how much red shirt do I have\".",
      };
    }

    return { parsed };
  }

  private afterClassify(state: GraphState): string {
    const parsed = state.parsed!;
    const hasPending =
      !!state.input.pendingReview && state.input.pendingReview.length > 0;

    // Pending review takes priority: CONFIRM/CANCEL/short replies route here
    // first. If the owner sent a brand-new command while a review is open, the
    // pending handler still cancels the old one and lets the new flow proceed.
    if (hasPending) return 'handle_pending';

    if (parsed.intent === 'QUERY') return 'query_inventory';
    if (isMutationIntent(parsed.intent)) return 'route_by_mode';

    return 'respond_clarify';
  }

  // -----------------------------------------------------------------------
  // Node: handle_pending — CONFIRM applies, CANCEL drops, else re-route
  // -----------------------------------------------------------------------

  private async handlePendingNode(state: GraphState): Promise<Partial<GraphState>> {
    const parsed = state.parsed!;
    const pending = state.input.pendingReview!;

    if (parsed.intent === 'CONFIRM') {
      return { resolved: pending };
    }

    if (parsed.intent === 'CANCEL') {
      return {
        shortCircuit: true,
        reply: 'OK, cancelled. Nothing was changed.',
        newPending: null,
      };
    }

    // Anything else → treat as a new command, drop the old pending.
    if (isMutationIntent(parsed.intent)) {
      // Drop pending, let the normal mutation path build a fresh review list.
      // We do this inline rather than re-entering classify_intent: re-routing
      // mid-graph would also require a re-classify with the now-empty pending.
      const resolved = await this.resolveOperations(
        state.input.businessId,
        parsed.operations,
      );
      const reply = this.formatReviewList(resolved);
      return {
        resolved,
        reply,
        newPending: resolved.some((r) => !r.unresolved) ? resolved : null,
      };
    }

    if (parsed.intent === 'QUERY') {
      const reply = await this.runQuery(state.input.businessId, parsed);
      return {
        shortCircuit: true,
        reply,
        newPending: pending, // keep the pending list around
      };
    }

    // OTHER / clarification while a review is pending — re-state the review.
    return {
      shortCircuit: true,
      reply:
        (parsed.clarification ?? "I didn't catch that.") +
        '\n\n' +
        this.formatReviewList(pending),
      newPending: pending,
    };
  }

  private afterPending(state: GraphState): string {
    if (state.shortCircuit) return END;
    if (state.resolved.length > 0 && state.parsed?.intent === 'CONFIRM') {
      return 'apply_pending';
    }
    // New-command-mid-review path: build_review already wrote reply/newPending
    // inside handle_pending — just exit.
    return END;
  }

  // -----------------------------------------------------------------------
  // Node: route_by_mode — EXTERNAL short-circuits writes; MANAGED proceeds
  // -----------------------------------------------------------------------

  private async routeByModeNode(state: GraphState): Promise<Partial<GraphState>> {
    if (state.input.inventoryMode === 'EXTERNAL_GOOGLE_SHEETS') {
      // ASSERTION (kept as a comment for future maintainers + unit tests): in
      // EXTERNAL mode, NO write-intent message ever touches prisma.product —
      // the graph returns here before reaching apply_pending/build_review.
      return {
        shortCircuit: true,
        reply: buildExternalModeWriteReply({
          sheetId: state.input.googleSheetId,
        }),
        newPending: null,
      };
    }

    const resolved = await this.resolveOperations(
      state.input.businessId,
      state.parsed!.operations,
    );
    return { resolved };
  }

  private afterRoute(state: GraphState): string {
    if (state.shortCircuit) return END;
    return 'build_review';
  }

  // -----------------------------------------------------------------------
  // Node: build_review — turn resolved ops into a confirmation message
  // -----------------------------------------------------------------------

  private async buildReviewNode(state: GraphState): Promise<Partial<GraphState>> {
    const reply = this.formatReviewList(state.resolved);
    // Stash if at least one op is actionable (some unresolved is fine — the
    // owner can correct by sending a new message; CONFIRM only applies the
    // resolved ones).
    const actionable = state.resolved.filter((r) => !r.unresolved);
    return {
      reply,
      newPending: actionable.length > 0 ? state.resolved : null,
    };
  }

  // -----------------------------------------------------------------------
  // Node: apply_pending — single transactional InventoryService.bulkApply
  // -----------------------------------------------------------------------

  private async applyPendingNode(state: GraphState): Promise<Partial<GraphState>> {
    const businessId = state.input.businessId;
    const actionable = state.resolved.filter((r) => !r.unresolved);
    if (actionable.length === 0) {
      return {
        reply:
          "Nothing to apply — I couldn't match any of those to your products. Try again with the exact product name.",
        newPending: null,
      };
    }

    const ops = actionable.map((r) => this.toApplyOp(r));

    try {
      const result = await this.inventoryService.bulkApply(businessId, ops);
      const lines: string[] = ['Done. New levels:'];
      for (const a of result.applied) {
        lines.push(`- ${a.name}: ${a.stockCount} in stock`);
      }
      return { reply: lines.join('\n'), newPending: null };
    } catch (err) {
      this.logger.error(
        `Stock-agent apply failed for ${businessId}: ${(err as Error).message}`,
      );
      return {
        reply:
          "Sorry, I couldn't apply those changes — the update failed. Nothing was saved. Please try again.",
        newPending: null,
      };
    }
  }

  private toApplyOp(
    r: ResolvedOperation,
  ): Parameters<InventoryService['bulkApply']>[1][number] {
    const p = r.parsed;
    if (p.intent === 'ADD') {
      return {
        kind: 'create',
        data: {
          name: p.name ?? p.ref,
          price: p.price ?? 0,
          stockCount: p.initialStock ?? 0,
          category: p.category,
          sku: p.sku,
        },
      };
    }
    if (p.intent === 'REMOVE') {
      return { kind: 'remove', productId: r.product!.id };
    }
    const data: Record<string, unknown> = {};
    if (p.intent === 'SET_STOCK') data.stockCount = Math.max(0, p.to ?? 0);
    if (p.intent === 'ADJUST_STOCK') {
      const next = (r.product!.currentStock ?? 0) + (p.delta ?? 0);
      data.stockCount = Math.max(0, next);
    }
    if (p.intent === 'UPDATE') {
      if (p.price !== undefined) data.price = p.price;
      if (p.category !== undefined) data.category = p.category;
      if (p.sku !== undefined) data.sku = p.sku;
      if (p.name !== undefined) data.name = p.name;
    }
    return { kind: 'update', productId: r.product!.id, data };
  }

  // -----------------------------------------------------------------------
  // Node: query_inventory — read-only, works in EXTERNAL mode too
  // -----------------------------------------------------------------------

  private async queryInventoryNode(state: GraphState): Promise<Partial<GraphState>> {
    const reply = await this.runQuery(state.input.businessId, state.parsed!);
    return { reply, newPending: state.input.pendingReview ?? null };
  }

  private async runQuery(
    businessId: string,
    parsed: ParsedStockCommand,
  ): Promise<string> {
    const kind = parsed.query ?? 'OTHER';

    if (kind === 'CATEGORIES') {
      const cats = await this.safeGetCategories(businessId);
      if (cats.length === 0) return "You don't have any categories yet.";
      return `Categories: ${cats.join(', ')}`;
    }

    if (kind === 'LOW' || kind === 'OUT_OF_STOCK') {
      const hits = await this.inventorySource
        .search(businessId, { searchTerms: '' })
        .catch(() => [] as Array<{ name: string; stockCount: number }>);
      const filtered = hits.filter((p) =>
        kind === 'OUT_OF_STOCK' ? p.stockCount === 0 : p.stockCount <= 5,
      );
      if (filtered.length === 0) {
        return kind === 'OUT_OF_STOCK'
          ? "Nothing is out of stock right now."
          : "Nothing is low on stock right now.";
      }
      const label = kind === 'OUT_OF_STOCK' ? 'Out of stock' : 'Low stock';
      return `${label}:\n${filtered.map((p) => `- ${p.name}: ${p.stockCount}`).join('\n')}`;
    }

    // STOCK_OF or OTHER: search by ref
    const ref = parsed.queryRef ?? parsed.operations[0]?.ref ?? '';
    if (!ref) {
      return "Tell me which product? e.g. 'how much red shirt do I have?'";
    }
    const hits = await this.inventorySource.search(businessId, {
      searchTerms: ref,
    });
    if (hits.length === 0) {
      return `No match for "${ref}". Check the spelling or list a category.`;
    }
    if (hits.length === 1) {
      return `${hits[0].name}: ${hits[0].stockCount} in stock.`;
    }
    return [
      'Found a few matches:',
      ...hits.slice(0, 5).map((p) => `- ${p.name}: ${p.stockCount} in stock`),
    ].join('\n');
  }

  // -----------------------------------------------------------------------
  // Node: respond_clarify — OTHER intent or LLM parse failure
  // -----------------------------------------------------------------------

  private async respondClarifyNode(state: GraphState): Promise<Partial<GraphState>> {
    const parsed = state.parsed!;
    const reply =
      parsed.clarification ??
      "I didn't catch that. You can say things like \"sold 3 red shirts\", \"restock samba 20\", \"how much red shirt do I have\", or \"what's low\".";
    return { reply, newPending: null };
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  private makeFastLlm() {
    // tighter than customer agent — we need strict JSON
    return createChatModel({ temperature: 0.1, maxTokens: 1024 });
  }

  private safeParseJson(raw: string): ParsedStockCommand | null {
    if (!raw) return null;
    // Strip common ```json fences the model sometimes adds despite instructions.
    const cleaned = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    try {
      const obj = JSON.parse(cleaned);
      if (!obj || typeof obj !== 'object') return null;
      if (!STOCK_INTENTS.includes((obj as { intent: string }).intent as never)) {
        return null;
      }
      if (!Array.isArray((obj as { operations?: unknown }).operations)) {
        (obj as { operations: ParsedOperation[] }).operations = [];
      }
      return obj as ParsedStockCommand;
    } catch {
      return null;
    }
  }

  private async safeGetCategories(businessId: string): Promise<string[]> {
    try {
      return await this.inventorySource.getCategories(businessId);
    } catch {
      return [];
    }
  }

  /**
   * Resolve each parsed op against the business's inventory source. ADD creates
   * a new product (no existing match required); everything else needs exactly
   * one matching active product or the op is marked unresolved.
   *
   * Uses `InventorySource` so EXTERNAL-mode reads still work even though we
   * short-circuit writes earlier (`route_by_mode`). For QUERY we don't reach
   * here at all; query_inventory handles it directly.
   */
  private async resolveOperations(
    businessId: string,
    ops: ParsedOperation[],
  ): Promise<ResolvedOperation[]> {
    const resolved: ResolvedOperation[] = [];
    for (const op of ops) {
      if (op.intent === 'ADD') {
        const newName = op.name ?? op.ref;
        const preview = [
          `ADD "${newName}"`,
          op.price !== undefined ? `price ${op.price}` : null,
          `initial stock ${op.initialStock ?? 0}`,
          op.category ? `category ${op.category}` : null,
        ]
          .filter(Boolean)
          .join(', ');
        resolved.push({
          parsed: op,
          product: null,
          preview,
          destructive: false,
        });
        continue;
      }

      const hits = await this.inventorySource
        .search(businessId, { searchTerms: op.ref })
        .catch(() => [] as Array<{
          id: string;
          name: string;
          stockCount: number;
          price: number;
        }>);

      if (hits.length === 0) {
        resolved.push({
          parsed: op,
          product: null,
          preview: `(no match for "${op.ref}")`,
          destructive: false,
          unresolved: 'NOT_FOUND',
        });
        continue;
      }

      // Prefer a strong single hit. If top two scores are close, treat as
      // ambiguous — the InventorySource sorts by score, so just look at counts.
      if (hits.length > 1) {
        // Heuristic: if the top hit is an exact (case-insensitive) name match
        // of the ref, accept it; otherwise ask.
        const exact = hits.find(
          (h) => h.name.toLowerCase() === op.ref.toLowerCase(),
        );
        if (!exact) {
          resolved.push({
            parsed: op,
            product: null,
            preview: `(multiple matches for "${op.ref}")`,
            destructive: false,
            unresolved: 'AMBIGUOUS',
            ambiguousCandidates: hits
              .slice(0, 5)
              .map((h) => ({ id: h.id, name: h.name })),
          });
          continue;
        }
      }

      const top = hits[0];
      const product = {
        id: top.id,
        name: top.name,
        currentStock: top.stockCount,
        currentPrice: top.price,
      };

      let preview = '';
      let destructive = false;

      if (op.intent === 'REMOVE') {
        preview = `REMOVE ${product.name} (currently ${product.currentStock} in stock)`;
        destructive = true;
      } else if (op.intent === 'SET_STOCK') {
        const to = Math.max(0, op.to ?? 0);
        preview = `${product.name}: ${product.currentStock} → ${to}`;
        destructive = to === 0;
      } else if (op.intent === 'ADJUST_STOCK') {
        const delta = op.delta ?? 0;
        const next = Math.max(0, product.currentStock + delta);
        const sign = delta >= 0 ? '+' : '';
        preview = `${product.name}: ${product.currentStock} (${sign}${delta}) → ${next}`;
        destructive = next === 0 && product.currentStock > 0;
      } else if (op.intent === 'UPDATE') {
        const fields: string[] = [];
        if (op.price !== undefined) fields.push(`price → ${op.price}`);
        if (op.category !== undefined) fields.push(`category → ${op.category}`);
        if (op.sku !== undefined) fields.push(`sku → ${op.sku}`);
        if (op.name !== undefined) fields.push(`name → ${op.name}`);
        preview = `${product.name}: ${fields.join(', ') || '(no fields)'}`;
      }

      resolved.push({ parsed: op, product, preview, destructive });
    }
    return resolved;
  }

  private formatReviewList(resolved: ResolvedOperation[]): string {
    if (resolved.length === 0) {
      return "I didn't find any stock changes in that message. Try \"sold 3 red shirts\" or \"restock samba 20\".";
    }

    const lines: string[] = ['About to apply:'];
    let idx = 1;
    for (const r of resolved) {
      const tag = r.destructive ? ' [DESTRUCTIVE]' : '';
      const warn = r.unresolved
        ? r.unresolved === 'AMBIGUOUS' && r.ambiguousCandidates?.length
          ? ` — please retry with one of: ${r.ambiguousCandidates.map((c) => `"${c.name}"`).join(', ')}`
          : ' — not matched'
        : '';
      lines.push(`${idx}) ${r.preview}${tag}${warn}`);
      idx += 1;
    }
    const actionable = resolved.filter((r) => !r.unresolved).length;
    if (actionable > 0) {
      lines.push('', 'Reply YES to apply, NO to cancel.');
    } else {
      lines.push(
        '',
        "Nothing here matched your inventory. Resend with the exact product name.",
      );
    }
    return lines.join('\n');
  }
}
