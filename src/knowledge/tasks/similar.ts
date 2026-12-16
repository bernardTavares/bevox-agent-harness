/**
 * The published items most like a text, read from the search copy of the
 * FAQ (contract 1.4.0).
 *
 * `ai.suggest_answer` and `ai.validate` show published items to the model,
 * and so does the conversation with the auditor (`ai.audit_chat`, contract
 * 1.6.0), for the message of the person. They find them with the retriever
 * the search itself uses, over the source `faq`, and read the text of each
 * item from its document.
 *
 * What counts as an item: a chunk whose metadata carries the `item_id` the
 * index worker writes, of a document that still has chunks when it is read.
 * A deleted item leaves a tombstone with no chunk, so it is never found; a
 * document ingested by hand has no `item_id`, so it is not an item.
 *
 * There is no minimum score: the tasks want the nearest items, however near
 * they are, and the model decides what they are worth.
 *
 * Everything is filtered by the organization of the request, twice: by the
 * retriever in the search and by the store in the read.
 */
import { z } from "zod";

import type { RetrievedChunk, Retriever } from "../../rag/types.js";
import { FAQ_SOURCE, type FaqItemContent, type FaqItemReader } from "../faq-index-store.js";

import { KnowledgeTaskError } from "./errors.js";

/**
 * How many chunks the search is asked for per item wanted. The retriever
 * ranks chunks, and an item has one chunk, or a few when its answer is long.
 * When the best chunks belong to fewer items than this allows for, the list
 * comes out shorter than the number asked for: it is still the nearest items,
 * best first.
 */
export const SIMILAR_CHUNKS_PER_ITEM = 4;

/** A published item and how near the text its best chunk is. */
export interface SimilarItem extends FaqItemContent {
  /** Cosine similarity of the best chunk of the item, in [0, 1]. */
  score: number;
}

export interface SimilarItemsDeps {
  /** The retriever the search uses: same embedder, same tables. */
  retriever: Retriever;
  store: FaqItemReader;
}

export interface SimilarItemsQuery {
  organizationId: string;
  text: string;
  /** How many items to return, at most. */
  limit: number;
  /** An item to leave out: the one the text itself comes from. */
  excludeItemId?: string;
}

const itemIdSchema = z.string().uuid();

/** The item of a chunk of the copy, or nothing when the chunk is not of an item. */
export function itemIdOf(chunk: RetrievedChunk): string | null {
  if (chunk.source !== FAQ_SOURCE) return null;
  const itemId = itemIdSchema.safeParse(chunk.metadata["item_id"]);
  return itemId.success ? itemId.data : null;
}

/**
 * The distinct published items most like the text, best first, up to
 * `limit`. Throws `KnowledgeTaskError`: `embedding_failed` when the search
 * could not be made, `store_failed` when the documents could not be read.
 */
export async function findSimilarItems(
  deps: SimilarItemsDeps,
  query: SimilarItemsQuery,
): Promise<SimilarItem[]> {
  if (query.limit <= 0 || query.text.trim() === "") return [];
  const excluded = query.excludeItemId?.toLowerCase();
  // The item left out is likely the best match: ask for one more.
  const wanted = query.limit + (excluded === undefined ? 0 : 1);

  let chunks: RetrievedChunk[];
  try {
    chunks = await deps.retriever.retrieve({
      query: query.text,
      organizationId: query.organizationId,
      source: FAQ_SOURCE,
      topK: wanted * SIMILAR_CHUNKS_PER_ITEM,
    });
  } catch (err) {
    // The retriever embeds the text and then searches the vectors, and does
    // not say which of the two failed. The embedding is the call that leaves
    // the process; the cause is kept for the log.
    throw new KnowledgeTaskError("embedding_failed", { cause: err });
  }

  const bestScore = new Map<string, number>();
  for (const chunk of chunks) {
    const itemId = itemIdOf(chunk);
    if (itemId === null || itemId.toLowerCase() === excluded) continue;
    const known = bestScore.get(itemId);
    if (known === undefined || chunk.score > known) bestScore.set(itemId, chunk.score);
  }
  const nearest = [...bestScore.entries()].sort(([, a], [, b]) => b - a).slice(0, query.limit);
  if (nearest.length === 0) return [];

  let documents: FaqItemContent[];
  try {
    documents = await deps.store.readItems(
      query.organizationId,
      nearest.map(([itemId]) => itemId),
    );
  } catch (err) {
    throw new KnowledgeTaskError("store_failed", { cause: err });
  }

  const byId = new Map(documents.map((document) => [document.itemId, document]));
  const found: SimilarItem[] = [];
  for (const [itemId, score] of nearest) {
    // Deleted between the search and the read: it is not published any more.
    const document = byId.get(itemId);
    if (document) found.push({ ...document, score });
  }
  return found;
}
