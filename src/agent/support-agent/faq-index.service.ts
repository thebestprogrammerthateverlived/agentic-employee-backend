import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import faqData from './faq.json';
import { tokenize } from './docs-index.service';

export interface FaqEntry {
  id: string;
  question: string;
  answer: string;
  tags: string[];
}

export interface FaqMatch {
  entry: FaqEntry;
  score: number;
}

/**
 * Lightweight scorer over the curated FAQ entries. We deliberately keep this
 * separate from the BM25 docs index because FAQ entries are short, hand-curated,
 * and we want literal tag matches to dominate. The scoring is simple:
 *   - +3 per query token that matches a tag
 *   - +2 per query token that matches the question
 *   - +1 per query token that matches the answer
 *   - heavy bonus if every token of a 2+ word query appears in the question
 *
 * This is a few dozen lines and works better than BM25 for ~30 short entries.
 */
@Injectable()
export class FaqIndexService implements OnModuleInit {
  private readonly logger = new Logger(FaqIndexService.name);
  private entries: FaqEntry[] = [];

  onModuleInit(): void {
    this.entries = (faqData as FaqEntry[]).slice();
    this.logger.log(`FAQ index loaded: ${this.entries.length} entries`);
  }

  size(): number {
    return this.entries.length;
  }

  all(): readonly FaqEntry[] {
    return this.entries;
  }

  search(query: string, topN = 3): FaqMatch[] {
    const qTokens = tokenize(query);
    if (qTokens.length === 0) return [];
    const qSet = new Set(qTokens);

    const scored: FaqMatch[] = [];
    for (const entry of this.entries) {
      const tagTokens = new Set(entry.tags.flatMap((t) => tokenize(t)));
      const qTokensSet = new Set(tokenize(entry.question));
      const aTokensSet = new Set(tokenize(entry.answer));

      let score = 0;
      for (const t of qSet) {
        if (tagTokens.has(t)) score += 3;
        if (qTokensSet.has(t)) score += 2;
        if (aTokensSet.has(t)) score += 1;
      }

      // Bonus when every query token appears in the question (strong intent match)
      if (qSet.size >= 2 && [...qSet].every((t) => qTokensSet.has(t))) {
        score += 5;
      }

      if (score > 0) scored.push({ entry, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topN);
  }
}
