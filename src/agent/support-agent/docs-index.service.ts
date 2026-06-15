import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/**
 * In-memory BM25 retriever over the project's docs/*.md files.
 *
 * Why BM25 and not embeddings: P7 needs to retrieve answers from ~10 long
 * markdown docs + 30 FAQ entries on every owner-support turn. Embeddings would
 * require an external store and re-indexing on every doc edit. BM25 gives us
 * top-k retrieval in <1ms on this corpus with zero new dependencies and no
 * vector store. See verification notes in the report.
 *
 * Defaults (k1=1.2, b=0.75) match Lucene/Elasticsearch — well-studied baseline
 * for short-to-medium documents. We split docs into ~500-token (~2000-char)
 * chunks to keep retrieval scoped to a single section.
 *
 * Refresh: not implemented — restart picks up doc edits. This is intentional
 * for MVP (docs change rarely).
 */

interface IndexedChunk {
  id: string; // {sourcePath}#{chunkIndex}
  sourcePath: string; // relative path under docs/
  heading: string | null; // last H1/H2/H3 seen before this chunk
  text: string; // raw chunk text (markdown)
  tokens: string[]; // lower-cased, tokenized
  tf: Map<string, number>; // term → freq in this chunk
  length: number; // token count
}

export interface RetrievedChunk {
  id: string;
  sourcePath: string;
  heading: string | null;
  text: string;
  score: number;
}

const CHUNK_SIZE_CHARS = 2000; // ~500 tokens
const CHUNK_OVERLAP_CHARS = 200; // small overlap so headings stay grouped
const K1 = 1.2;
const B = 0.75;
// Very basic English stop-word list; keeps token vocab manageable without
// dropping anything domain-specific.
const STOP_WORDS = new Set<string>([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'do', 'for', 'from',
  'has', 'have', 'he', 'her', 'his', 'i', 'if', 'in', 'is', 'it', 'its', 'me',
  'my', 'no', 'not', 'of', 'on', 'or', 'our', 's', 'so', 't', 'the', 'their',
  'them', 'they', 'this', 'to', 'was', 'we', 'were', 'what', 'when', 'will',
  'with', 'you', 'your',
]);

@Injectable()
export class DocsIndexService implements OnModuleInit {
  private readonly logger = new Logger(DocsIndexService.name);
  private chunks: IndexedChunk[] = [];
  private df = new Map<string, number>(); // term → number of chunks containing it
  private avgLength = 0;
  private ready = false;

  async onModuleInit(): Promise<void> {
    try {
      await this.buildIndex();
    } catch (err) {
      // Don't crash the app if the docs folder is missing in a stripped image.
      this.logger.warn(
        `Failed to build docs index: ${(err as Error).message}. Support agent will fall back to FAQ only.`,
      );
    }
  }

  isReady(): boolean {
    return this.ready;
  }

  size(): number {
    return this.chunks.length;
  }

  /**
   * Returns the top-N chunks by BM25 score for the query. Empty result if the
   * index is empty or every query token is a stop-word.
   */
  search(query: string, topN = 3): RetrievedChunk[] {
    if (!this.ready || this.chunks.length === 0) return [];

    const queryTokens = tokenize(query);
    if (queryTokens.length === 0) return [];

    const N = this.chunks.length;
    const scored: { chunk: IndexedChunk; score: number }[] = [];

    for (const chunk of this.chunks) {
      let score = 0;
      for (const qt of queryTokens) {
        const tf = chunk.tf.get(qt);
        if (!tf) continue;
        const df = this.df.get(qt) ?? 0;
        if (df === 0) continue;
        // IDF: log((N - df + 0.5) / (df + 0.5) + 1) — the +1 prevents negative
        // IDF when a term appears in more than half the chunks.
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        // TF saturation + length norm.
        const lengthNorm = 1 - B + B * (chunk.length / this.avgLength);
        const tfNorm = (tf * (K1 + 1)) / (tf + K1 * lengthNorm);
        score += idf * tfNorm;
      }
      if (score > 0) scored.push({ chunk, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topN).map(({ chunk, score }) => ({
      id: chunk.id,
      sourcePath: chunk.sourcePath,
      heading: chunk.heading,
      text: chunk.text,
      score,
    }));
  }

  // ---------------------------------------------------------------------------
  // Indexing
  // ---------------------------------------------------------------------------

  private async buildIndex(): Promise<void> {
    const docsDir = this.resolveDocsDir();
    const entries = await fs.readdir(docsDir, { withFileTypes: true });
    const mdFiles = entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
      .map((e) => path.join(docsDir, e.name));

    const allChunks: IndexedChunk[] = [];
    for (const filePath of mdFiles) {
      const raw = await fs.readFile(filePath, 'utf8');
      const rel = path.relative(docsDir, filePath).replace(/\\/g, '/');
      const fileChunks = chunkMarkdown(raw, rel);
      allChunks.push(...fileChunks);
    }

    const df = new Map<string, number>();
    let totalLen = 0;
    for (const chunk of allChunks) {
      totalLen += chunk.length;
      for (const term of chunk.tf.keys()) {
        df.set(term, (df.get(term) ?? 0) + 1);
      }
    }

    this.chunks = allChunks;
    this.df = df;
    this.avgLength = allChunks.length > 0 ? totalLen / allChunks.length : 0;
    this.ready = true;

    this.logger.log(
      `Docs index built: ${mdFiles.length} files, ${allChunks.length} chunks, vocab=${df.size}, avgLen=${this.avgLength.toFixed(1)}`,
    );
  }

  private resolveDocsDir(): string {
    // backend/src/agent/support-agent/docs-index.service.ts → backend/ → ../docs
    // When compiled, dist/main.js lives at backend/dist/main.js, so process.cwd()
    // is backend/ during normal `node dist/main.js` runs.
    return path.resolve(process.cwd(), '..', 'docs');
  }
}

// -----------------------------------------------------------------------------
// Helpers (exported for unit tests — not used by other modules)
// -----------------------------------------------------------------------------

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    // Keep alphanumerics and unicode word chars; collapse everything else.
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

export function chunkMarkdown(raw: string, sourcePath: string): IndexedChunk[] {
  const chunks: IndexedChunk[] = [];
  // Track the most recent heading so each chunk carries context.
  let lastHeading: string | null = null;
  // Slide window over the doc; on each window track the latest heading.
  let cursor = 0;
  const text = raw;
  let chunkIndex = 0;

  while (cursor < text.length) {
    const end = Math.min(cursor + CHUNK_SIZE_CHARS, text.length);
    let slice = text.slice(cursor, end);

    // Update lastHeading from any heading inside or before this slice.
    const headingMatch = /^(#{1,3})\s+(.+)$/m;
    const upTo = text.slice(0, end);
    const headings = [...upTo.matchAll(/^(#{1,3})\s+(.+)$/gm)];
    if (headings.length > 0) {
      lastHeading = headings[headings.length - 1][2].trim();
    }
    // Touch the original regex so linters don't complain about unused vars.
    void headingMatch;

    const tokens = tokenize(slice);
    if (tokens.length > 0) {
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      chunks.push({
        id: `${sourcePath}#${chunkIndex}`,
        sourcePath,
        heading: lastHeading,
        text: slice.trim(),
        tokens,
        tf,
        length: tokens.length,
      });
      chunkIndex += 1;
    }

    if (end >= text.length) break;
    cursor = end - CHUNK_OVERLAP_CHARS;
  }

  return chunks;
}
