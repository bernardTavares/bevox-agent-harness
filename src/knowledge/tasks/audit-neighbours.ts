/**
 * What an audit report reads, and who is compared with whom (contract
 * 1.6.0).
 *
 * The items of a report are of two sorts. The published ones are named by
 * the request, each at a version, and their text is read from the search
 * copy: one the copy does not hold, or holds at another version, is left out
 * and counted, so the report never reads a text that is not the one the
 * backend named. The ones in review are not in the copy: their text comes in
 * the request, and it is the text the index would hold for them
 * (`itemContent`). Everything is of the organization of the request and of
 * the source `faq`; a document of the copy that the request does not name is
 * never read and never a neighbour.
 *
 * The neighbours of an item are the other items of the report most like it.
 * The vectors of an item are the ones of its text, cut by the chunker of the
 * index and embedded by the embedder of the index, a batch of texts at a
 * time. That embedder keeps its own cache of vectors by text, so the text of
 * a published item, which the index worker embedded already, costs no new
 * embedding. Two items are as alike as their two nearest chunks:
 *  - among the published items, by the vector search of the copy with each
 *    vector of the item, the item itself left out in the query. A hit counts
 *    only when it is of a published item of the report, at the version that
 *    was read;
 *  - among the items in review, in memory, with the measure of the store
 *    (`cosineSimilarity`).
 * A neighbour counts at or above the floor of the report, and an item keeps
 * its best ones (`rankNeighbours`).
 *
 * A report of 2,000 items makes one search for each chunk of each item. A
 * few are in flight at a time, so a report does not take every connection of
 * the pool, and the comparisons in memory give the event loop a turn between
 * batches, so the worker keeps renewing the lock of its job.
 *
 * Nothing here calls a model or logs, and no error made here carries a text.
 */
import type { Chunker, Embedder, RetrievedChunk, VectorStore } from "../../rag/types.js";
import { FAQ_SOURCE, type FaqItemContent, type FaqItemReader } from "../faq-index-store.js";
import { itemContent } from "../indexer.js";
import type { AiAuditPayload } from "../messages.js";

import {
  AUDIT_NEIGHBOURS_MAX,
  rankNeighbours,
  type AuditNeighbour,
  type AuditNeighbourhood,
} from "./audit-groups.js";
import { KnowledgeTaskError } from "./errors.js";
import { cosineSimilarity } from "./overlay-search.js";
import { SIMILAR_CHUNKS_PER_ITEM, itemIdOf } from "./similar.js";

/** Published items one statement reads from the copy. */
export const AUDIT_READ_BATCH = 200;

/** Texts one call of the embedder is given. */
export const AUDIT_EMBED_BATCH = 100;

/** Searches of the copy a report has in flight, at most. */
export const AUDIT_SEARCHES_IN_FLIGHT = 4;

/**
 * Chunks one search is asked for. The store ranks chunks, and an item has
 * one chunk, or a few when its answer is long: this leaves room for the
 * neighbours an item keeps. A document of the copy that the report does not
 * audit takes a place here when it is among the nearest, so an item can come
 * out with fewer neighbours than it has: never with one that is not audited.
 */
export const AUDIT_SEARCH_TOP_K = AUDIT_NEIGHBOURS_MAX * SIMILAR_CHUNKS_PER_ITEM;

/** Comparisons of two vectors made in memory before the event loop gets a turn. */
export const AUDIT_COMPARISONS_PER_TURN = 1000;

/** One item a report audits, with the text that was read for it. */
export interface AuditItem {
  /** The id, as the request names it. */
  itemId: string;
  /** The version that was read: the one the request names. */
  versionId: string;
  /** Not published: its text came in the request. */
  inReview: boolean;
  sensitive: boolean;
  question: string;
  /** The whole text: what the index holds for the item, or would hold. */
  content: string;
}

export interface AuditReadDeps {
  /** The reading side of the copy. */
  store: Pick<FaqItemReader, "readItems">;
}

export interface AuditNeighbourDeps {
  /** The embedder of the search and of the index: the vectors compare. */
  embedder: Embedder;
  /** The vector search of the copy. */
  vectorStore: Pick<VectorStore, "similaritySearch">;
  /** The chunker of the index worker, with its defaults. */
  chunker: Chunker;
}

export interface AuditNeighbourScope {
  organizationId: string;
  items: readonly AuditItem[];
  /** The floor: a neighbour scores this or more (`KNOWLEDGE_AUDIT_MIN_SIMILARITY`). */
  minSimilarity: number;
}

/** Two spellings of one UUID are the same id. */
function sameId(one: string | null, other: string): boolean {
  return one !== null && one.toLowerCase() === other.toLowerCase();
}

/**
 * The items of a report: the published ones the copy holds at the version
 * requested, in the order of the request, then the ones in review. Throws
 * `KnowledgeTaskError` with `store_failed` when the copy cannot be read.
 */
export async function readAuditItems(
  deps: AuditReadDeps,
  organizationId: string,
  payload: Pick<AiAuditPayload, "published" | "in_review">,
): Promise<{ items: AuditItem[]; skipped: number }> {
  const held = new Map<string, FaqItemContent>();
  const ids = payload.published.map((item) => item.item_id);
  for (let offset = 0; offset < ids.length; offset += AUDIT_READ_BATCH) {
    let read: FaqItemContent[];
    try {
      read = await deps.store.readItems(
        organizationId,
        ids.slice(offset, offset + AUDIT_READ_BATCH),
      );
    } catch (err) {
      throw new KnowledgeTaskError("store_failed", { cause: err });
    }
    for (const item of read) held.set(item.itemId.toLowerCase(), item);
  }

  const items: AuditItem[] = [];
  let skipped = 0;
  for (const requested of payload.published) {
    const found = held.get(requested.item_id.toLowerCase());
    if (found === undefined || !sameId(found.versionId, requested.version_id)) {
      skipped += 1;
      continue;
    }
    items.push({
      itemId: requested.item_id,
      versionId: requested.version_id,
      inReview: false,
      sensitive: found.sensitive,
      question: found.question,
      content: found.content,
    });
  }
  for (const pending of payload.in_review) {
    items.push({
      itemId: pending.item_id,
      versionId: pending.version_id,
      inReview: true,
      sensitive: pending.sensitive,
      question: pending.question,
      content: itemContent(pending),
    });
  }
  return { items, skipped };
}

/** The vectors of each item, in the order of the items: one for each chunk of its text. */
async function embedItems(
  deps: AuditNeighbourDeps,
  items: readonly AuditItem[],
): Promise<number[][][]> {
  const texts: string[] = [];
  /** Where the chunks of each item start in `texts`, and how many they are. */
  const spans = items.map((item) => {
    const pieces = deps.chunker.chunk(item.content);
    const start = texts.length;
    for (const piece of pieces) texts.push(piece.content);
    return { start, count: pieces.length };
  });

  const vectors: number[][] = [];
  for (let offset = 0; offset < texts.length; offset += AUDIT_EMBED_BATCH) {
    const batch = texts.slice(offset, offset + AUDIT_EMBED_BATCH);
    let embedded: number[][];
    try {
      embedded = await deps.embedder.embed(batch);
    } catch (err) {
      throw new KnowledgeTaskError("embedding_failed", { cause: err });
    }
    if (embedded.length !== batch.length) throw new KnowledgeTaskError("embedding_failed");
    vectors.push(...embedded);
  }
  return spans.map((span) => vectors.slice(span.start, span.start + span.count));
}

/** The event loop gets a turn: timers, the renewal of a lock and other requests run. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * The neighbours of each item, in the order of the items. Throws
 * `KnowledgeTaskError` with `embedding_failed` when a vector cannot be made
 * or searched.
 */
export async function findAuditNeighbours(
  deps: AuditNeighbourDeps,
  scope: AuditNeighbourScope,
): Promise<AuditNeighbourhood[]> {
  const { items, minSimilarity } = scope;
  // One item has nothing to be compared with.
  if (items.length < 2) return items.map((item) => ({ itemId: item.itemId, neighbours: [] }));

  const vectors = await embedItems(deps, items);
  const candidates = items.map((): AuditNeighbour[] => []);
  const vectorsOf = (index: number): number[][] => vectors[index] ?? [];

  // Among the items in review: in memory, each item against each of them.
  const inReview = items.flatMap((item, index) => (item.inReview ? [index] : []));
  let compared = 0;
  for (let index = 0; index < items.length; index++) {
    for (const other of inReview) {
      const item = items[other];
      if (other === index || item === undefined) continue;
      let best = -Infinity;
      for (const own of vectorsOf(index)) {
        for (const theirs of vectorsOf(other)) {
          best = Math.max(best, cosineSimilarity(own, theirs));
          compared += 1;
        }
      }
      if (best >= minSimilarity) candidates[index]?.push({ itemId: item.itemId, score: best });
      if (compared >= AUDIT_COMPARISONS_PER_TURN) {
        compared = 0;
        await turn();
      }
    }
  }

  // Among the published items: by the vector search of the copy, one search
  // for each vector of each item that has a published item to find.
  const published = new Map<string, AuditItem>();
  for (const item of items) if (!item.inReview) published.set(item.itemId.toLowerCase(), item);
  const searches = items.flatMap((item, index) => {
    const others = published.size - (published.has(item.itemId.toLowerCase()) ? 1 : 0);
    return others > 0 ? vectorsOf(index).map((vector) => ({ index, item, vector })) : [];
  });

  // What the searches in flight share: where the next one starts, and the
  // first failure, after which none is started.
  const state: { next: number; failure: { error: unknown } | undefined } = {
    next: 0,
    failure: undefined,
  };
  const work = async (): Promise<void> => {
    while (state.failure === undefined && state.next < searches.length) {
      const search = searches[state.next++];
      if (search === undefined) continue;
      let hits: RetrievedChunk[];
      try {
        hits = await deps.vectorStore.similaritySearch({
          queryEmbedding: search.vector,
          organizationId: scope.organizationId,
          source: FAQ_SOURCE,
          topK: AUDIT_SEARCH_TOP_K,
          exclude: { source: FAQ_SOURCE, externalIds: [search.item.itemId] },
        });
      } catch (error) {
        state.failure ??= { error };
        return;
      }
      const own = search.item.itemId.toLowerCase();
      for (const hit of hits) {
        const found = published.get(itemIdOf(hit)?.toLowerCase() ?? "");
        // Not an item of the report, or the item itself.
        if (found === undefined || found.itemId.toLowerCase() === own) continue;
        // Published again since it was read: the chunk is of another text.
        const version = hit.metadata["version_id"];
        if (typeof version !== "string" || !sameId(version, found.versionId)) continue;
        if (hit.score >= minSimilarity) {
          candidates[search.index]?.push({ itemId: found.itemId, score: hit.score });
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(AUDIT_SEARCHES_IN_FLIGHT, searches.length) }, () => work()),
  );
  if (state.failure !== undefined) {
    throw new KnowledgeTaskError("embedding_failed", { cause: state.failure.error });
  }

  return items.map((item, index) => ({
    itemId: item.itemId,
    neighbours: rankNeighbours(candidates[index] ?? []),
  }));
}
