/**
 * The search of an evaluation round (contract 1.5.0): the search copy of the
 * FAQ as it is, or with pending changes laid over it, in memory only.
 *
 * The round consults the knowledge base with `consultKnowledge`, as an
 * execution does, and gives it a retriever made here instead of the
 * `RagRetriever` of the runtime. The two search the same tables with the
 * same embedder. This one is built from the embedder and the vector search
 * because it needs the vector of the query, and because it keeps what it
 * found for the round to read:
 *  - the hits at or above the minimum score, best first. The minimum score
 *    is applied here, not passed down to the store as a filter, so that
 *  - the best score the search saw is known whatever the minimum (`null`
 *    when it saw nothing).
 *
 * With changes (a review round) every search is made twice with one query
 * vector. The baseline is the published copy as it is. The overlay is what
 * the agent would find if the changes were published:
 *  - the published chunks of the changed items are left out, by the store,
 *    in its query: the rows it returns are the best of what is left;
 *  - the chunks of the new text are put in. The text of a change is
 *    `itemContent` (question, keywords, answer), cut by the chunker of the
 *    index worker and embedded by the embedder of the index, with the
 *    metadata the index worker writes and the question as the title. Each
 *    chunk is scored against the query vector with the measure of the
 *    store: cosine similarity, `1 - cosine distance`, and nothing below 0;
 *  - the two are merged, sorted best first and cut at `top_k`.
 * The round compares the two lists to tell whether a change touched what a
 * question finds.
 *
 * The vectors of the changes are computed once, when the search is
 * prepared, not once per question. Nothing is ever written: neither the
 * copy nor the changes outlive the round. (The embedder keeps its own cache
 * of vectors by text, as for any text it embeds.)
 *
 * Everything is of one organization and of the source `faq`: both are fixed
 * when the search is prepared, whatever a caller asks for later.
 *
 * Nothing here logs, and no error made here carries a text.
 */
import type {
  Chunker,
  Embedder,
  RetrieveOptions,
  RetrievedChunk,
  Retriever,
  VectorStore,
} from "../../rag/types.js";
import { FAQ_SOURCE } from "../faq-index-store.js";
import { itemContent, itemMetadata } from "../indexer.js";
import type { AiEvaluateChange } from "../messages.js";

import { KnowledgeTaskError } from "./errors.js";

export interface OverlaySearchDeps {
  /** The embedder of the search and of the index: the vectors compare. */
  embedder: Embedder;
  /** The vector search of the copy. */
  store: Pick<VectorStore, "similaritySearch">;
  /** The chunker of the index worker, with its defaults. */
  chunker: Chunker;
}

export interface OverlaySearchScope {
  organizationId: string;
  /** The pending changes of a review round; none in a full round. */
  changes: readonly AiEvaluateChange[];
  /** How many hits a search returns when the caller names no `topK`. */
  defaultTopK: number;
}

/** One list of hits, as a search with a minimum score sees the copy. */
export interface SearchView {
  /** The hits at or above the minimum score, best first, `top_k` at most. */
  hits: RetrievedChunk[];
  /**
   * What tells each hit from any other, in the order of `hits`: a stored
   * chunk by its id, a chunk of a change by its item and its position.
   */
  identities: string[];
  /** The best score the search saw, whatever the minimum; `null` when it saw nothing. */
  bestScore: number | null;
}

/** What one search found. */
export interface SearchFound {
  /** What the agent would find: the copy with the changes over it. */
  overlay: SearchView;
  /** The two ordered lists differ: a change touched what this query finds. Never in a full round. */
  changed: boolean;
}

/** A chunk of a pending change, ready to be scored against a query. */
interface ChangeChunk {
  identity: string;
  embedding: number[];
  chunk: Omit<RetrievedChunk, "score">;
}

interface ScoredHit {
  identity: string;
  chunk: RetrievedChunk;
}

/**
 * Cosine similarity of two vectors, which is the score of the vector store
 * (`1 - (a <=> b)` in pgvector). 0 when one of them has no direction.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((identity, index) => identity === b[index]);
}

function view(ranked: readonly ScoredHit[], minScore: number): SearchView {
  const matches = ranked.filter((hit) => hit.chunk.score >= minScore);
  return {
    hits: matches.map((hit) => hit.chunk),
    identities: matches.map((hit) => hit.identity),
    bestScore: ranked[0]?.chunk.score ?? null,
  };
}

function stored(chunk: RetrievedChunk): ScoredHit {
  return { identity: `chunk:${chunk.chunkId}`, chunk };
}

/**
 * One search of the round, as the retriever `consultKnowledge` calls. It
 * keeps what it found, and why it failed when it did: the consult turns a
 * failure of its retriever into a status, and the round needs the code.
 */
export class SearchProbe implements Retriever {
  /** What the search found; `undefined` until it ran, and when it failed. */
  found: SearchFound | undefined;
  /** Why the search could not be made, with the code of the contract. */
  failure: KnowledgeTaskError | undefined;

  constructor(
    private readonly deps: OverlaySearchDeps,
    private readonly organizationId: string,
    private readonly changes: readonly ChangeChunk[],
    private readonly changedItemIds: readonly string[],
    private readonly defaultTopK: number,
  ) {}

  async retrieve(opts: RetrieveOptions): Promise<RetrievedChunk[]> {
    const topK = opts.topK ?? this.defaultTopK;
    const minScore = opts.minScore ?? 0;
    if (opts.query.trim() === "" || topK <= 0) {
      this.found = { overlay: { hits: [], identities: [], bestScore: null }, changed: false };
      return [];
    }

    // Embedded once: the baseline, the overlay and the chunks of the changes
    // are all compared with this one vector.
    let vector: number[];
    try {
      const [embedded] = await this.deps.embedder.embed([opts.query]);
      if (!embedded) throw new Error("overlay search: the embedder returned no vector");
      vector = embedded;
    } catch (err) {
      throw this.fail("embedding_failed", err);
    }

    const search = (exclude: boolean): Promise<RetrievedChunk[]> =>
      this.deps.store.similaritySearch({
        queryEmbedding: vector,
        organizationId: this.organizationId,
        source: FAQ_SOURCE,
        topK,
        ...(exclude ? { exclude: { source: FAQ_SOURCE, externalIds: this.changedItemIds } } : {}),
      });

    const reviewing = this.changedItemIds.length > 0;
    let published: RetrievedChunk[];
    let remaining: RetrievedChunk[];
    try {
      published = await search(false);
      remaining = reviewing ? await search(true) : published;
    } catch (err) {
      throw this.fail("store_failed", err);
    }

    if (!reviewing) {
      const overlay = view(published.map(stored), minScore);
      this.found = { overlay, changed: false };
      return overlay.hits;
    }

    const pending = this.changes
      .map(
        (change): ScoredHit => ({
          identity: change.identity,
          chunk: { ...change.chunk, score: cosineSimilarity(vector, change.embedding) },
        }),
      )
      // The store returns nothing below 0 either.
      .filter((hit) => hit.chunk.score >= 0);
    const merged = [...remaining.map(stored), ...pending]
      .sort((a, b) => b.chunk.score - a.chunk.score)
      .slice(0, topK);

    const overlay = view(merged, minScore);
    const baseline = view(published.map(stored), minScore);
    this.found = { overlay, changed: !sameOrder(overlay.identities, baseline.identities) };
    return overlay.hits;
  }

  private fail(code: "embedding_failed" | "store_failed", cause: unknown): KnowledgeTaskError {
    this.failure = new KnowledgeTaskError(code, { cause });
    return this.failure;
  }
}

/**
 * The search of one round: the copy of one organization, and the chunks of
 * the pending changes with their vectors.
 */
export class OverlaySearch {
  private readonly changedIds: ReadonlySet<string>;

  private constructor(
    private readonly deps: OverlaySearchDeps,
    private readonly scope: OverlaySearchScope,
    private readonly changes: readonly ChangeChunk[],
  ) {
    this.changedIds = new Set(scope.changes.map((change) => change.item_id.toLowerCase()));
  }

  /**
   * Cuts and embeds the text of the changes: one embedding call for the
   * round, and none when there is no change. Throws `KnowledgeTaskError`
   * with `embedding_failed` when the vectors cannot be computed.
   */
  static async prepare(deps: OverlaySearchDeps, scope: OverlaySearchScope): Promise<OverlaySearch> {
    const pieces: Array<{
      change: AiEvaluateChange;
      /** The position of the change in the request, and of the piece in its text. */
      document: number;
      position: number;
      content: string;
    }> = [];
    scope.changes.forEach((change, document) => {
      deps.chunker.chunk(itemContent(change)).forEach((piece, position) => {
        pieces.push({ change, document, position, content: piece.content });
      });
    });
    if (pieces.length === 0) return new OverlaySearch(deps, scope, []);

    let embeddings: number[][];
    try {
      embeddings = await deps.embedder.embed(pieces.map((piece) => piece.content));
    } catch (err) {
      throw new KnowledgeTaskError("embedding_failed", { cause: err });
    }
    if (embeddings.length !== pieces.length) throw new KnowledgeTaskError("embedding_failed");

    const chunks = pieces.map((piece, index): ChangeChunk => {
      const embedding = embeddings[index];
      if (!embedding) throw new KnowledgeTaskError("embedding_failed");
      return {
        identity: `change:${piece.change.item_id.toLowerCase()}:${piece.position}`,
        embedding,
        chunk: {
          // Not rows of the copy: ids no stored chunk or document can have.
          chunkId: -(index + 1),
          documentId: -(piece.document + 1),
          content: piece.content,
          source: FAQ_SOURCE,
          title: piece.change.question,
          metadata: itemMetadata(piece.change),
        },
      };
    });
    return new OverlaySearch(deps, scope, chunks);
  }

  /** Whether the item has a pending change in this round. Two spellings of one UUID are one item. */
  hasChangeOf(itemId: string): boolean {
    return this.changedIds.has(itemId.toLowerCase());
  }

  /** A retriever for one search, which keeps what that search found. */
  probe(): SearchProbe {
    return new SearchProbe(
      this.deps,
      this.scope.organizationId,
      this.changes,
      [...this.changedIds],
      this.scope.defaultTopK,
    );
  }
}
