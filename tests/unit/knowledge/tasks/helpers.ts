/**
 * Fakes shared by the tests of the knowledge tasks: a search copy in memory
 * (a retriever and a reader over the same items), a model response, and,
 * for the evaluation round, a copy with vectors: an embedder that knows the
 * vector of each text of the test and a vector search over what the test
 * published. Every id and every text here is invented.
 */
import { vi } from "vitest";

import type { LLMResponse } from "../../../../src/integration/llm-gateway.js";
import type { FaqItemContent, FaqItemReader } from "../../../../src/knowledge/faq-index-store.js";
import { itemContent } from "../../../../src/knowledge/indexer.js";
import { RecursiveChunker } from "../../../../src/rag/chunker.js";
import type {
  Embedder,
  RetrieveOptions,
  RetrievedChunk,
  Retriever,
  SimilaritySearchOptions,
  VectorStore,
} from "../../../../src/rag/types.js";

export const ORG = "22222222-2222-4222-8222-222222222222";
export const OTHER_ORG = "99999999-9999-4999-8999-999999999999";
export const ITEM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const ITEM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const ITEM_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
/** An id that is in no copy. */
export const UNKNOWN_ITEM = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

/** A model response with the given text. 1200 and 85 tokens of gpt-4o-mini cost 231 micros. */
export function response(content: string | null, over: Partial<LLMResponse> = {}): LLMResponse {
  return {
    content,
    tool_calls: [],
    usage: { input_tokens: 1200, output_tokens: 85, total_tokens: 1285 },
    model: "gpt-4o-mini",
    provider: "openai",
    latency_ms: 1,
    ...over,
  };
}

/** The usage of one `response()`. */
export const ONE_CALL_USAGE = {
  input_tokens: 1200,
  output_tokens: 85,
  cost_usd_micros: 231,
  model: "gpt-4o-mini",
};

/** The usage of two of them. */
export const TWO_CALLS_USAGE = {
  input_tokens: 2400,
  output_tokens: 170,
  cost_usd_micros: 462,
  model: "gpt-4o-mini",
};

/** The usage of that many `response()`. */
export function usageOfCalls(calls: number) {
  return {
    input_tokens: 1200 * calls,
    output_tokens: 85 * calls,
    cost_usd_micros: 231 * calls,
    model: "gpt-4o-mini",
  };
}

export function item(itemId: string, over: Partial<FaqItemContent> = {}): FaqItemContent {
  const letter = itemId.slice(0, 1).toUpperCase();
  return {
    itemId,
    question: `Question ${letter}?`,
    content: `Question ${letter}?\nAnswer ${letter}.`,
    sensitive: false,
    versionId: VERSION_PUBLISHED,
    ...over,
  };
}

/**
 * A search copy of one organization: the search returns one chunk per item,
 * in the order given (best first), and the reader returns their documents
 * and their questions. Another organization finds nothing.
 */
export function makeCopy(items: FaqItemContent[], organizationId = ORG) {
  const retrieve = vi.fn<Retriever["retrieve"]>(async (opts: RetrieveOptions) => {
    if (opts.organizationId !== organizationId) return [];
    return items.slice(0, opts.topK ?? items.length).map(
      (found, index): RetrievedChunk => ({
        chunkId: index + 1,
        documentId: index + 1,
        content: found.content,
        score: 0.9 - index * 0.01,
        source: "faq",
        title: found.question,
        metadata: { item_id: found.itemId, sensitive: found.sensitive },
      }),
    );
  });
  const readItems = vi.fn<FaqItemReader["readItems"]>(async (askedOrganizationId, itemIds) =>
    askedOrganizationId === organizationId
      ? items.filter((candidate) => itemIds.includes(candidate.itemId))
      : [],
  );
  const readQuestions = vi.fn<FaqItemReader["readQuestions"]>(async (askedOrganizationId, limit) =>
    askedOrganizationId === organizationId
      ? items.slice(0, limit).map((candidate) => candidate.question)
      : [],
  );
  return {
    retriever: { retrieve },
    store: { readItems, readQuestions },
    retrieve,
    readItems,
    readQuestions,
  };
}

/** The content of every block of that name in a user message, in order. */
export function blocks(message: string, name: string): string[] {
  const pattern = new RegExp(`<${name}(?: id="[^"]*")?>\\n([\\s\\S]*?)\\n</${name}>`, "g");
  return [...message.matchAll(pattern)].map((match) => match[1] ?? "");
}

/** The ids of every block of that name in a user message, in order. */
export function blockIds(message: string, name: string): string[] {
  return [...message.matchAll(new RegExp(`<${name} id="([^"]*)">`, "g"))].map((m) => m[1] ?? "");
}

/** Dimensions of the invented vectors: one per query of a test, and one for everything else. */
const QUERY_AXES = 4;

/** The vector of the n-th query of a test: a direction of its own. */
export function queryVector(n = 0): number[] {
  const vector = new Array<number>(QUERY_AXES + 1).fill(0);
  vector[n] = 1;
  return vector;
}

/**
 * A vector whose score against the n-th query vector is the n-th number
 * given: `scored(0.9)` scores 0.9 against the first query and 0 against the
 * others.
 */
export function scored(...scores: number[]): number[] {
  const vector = new Array<number>(QUERY_AXES + 1).fill(0);
  let used = 0;
  scores.forEach((score, n) => {
    vector[n] = score;
    used += score * score;
  });
  vector[QUERY_AXES] = Math.sqrt(Math.max(0, 1 - used));
  return vector;
}

/** The score of the vector search, written out here on its own: cosine similarity. */
function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    aa += (a[i] ?? 0) ** 2;
    bb += (b[i] ?? 0) ** 2;
  }
  return aa === 0 || bb === 0 ? 0 : dot / Math.sqrt(aa * bb);
}

/** One item as the index worker would have written it, with the vector the test gives it. */
export interface PublishedItem {
  item_id: string;
  question: string;
  answer: string;
  keywords?: string[];
  sensitive?: boolean;
  /** The vector of its one chunk. */
  vector: number[];
  /** Another organization's, when the test says so. */
  organizationId?: string;
}

interface StoredChunk {
  chunkId: number;
  documentId: number;
  organizationId: string;
  source: string;
  externalId: string;
  title: string;
  content: string;
  metadata: Record<string, unknown>;
  embedding: number[];
}

/**
 * A search copy with vectors, in memory: the embedder returns the vector the
 * test registered for a text (and a direction no query has for any other
 * text), and the vector search ranks what the test published, as the store
 * does: by organization and source, leaving out what `exclude` names, best
 * first, `topK` at most and nothing below the minimum score.
 */
export function makeVectorCopy(organizationId = ORG) {
  const vectors = new Map<string, number[]>();
  const chunks: StoredChunk[] = [];

  const embed = vi.fn<Embedder["embed"]>(async (texts) =>
    texts.map((text) => vectors.get(text) ?? scored()),
  );
  const embedder: Embedder = { embed, model: "test-embedder", dim: QUERY_AXES + 1 };

  const similaritySearch = vi.fn<VectorStore["similaritySearch"]>(
    async (opts: SimilaritySearchOptions) => {
      const sources = opts.source === undefined ? null : [opts.source].flat();
      const excluded = new Set((opts.exclude?.externalIds ?? []).map((id) => id.toLowerCase()));
      return chunks
        .filter((chunk) => chunk.organizationId === opts.organizationId)
        .filter((chunk) => sources === null || sources.includes(chunk.source))
        .filter(
          (chunk) =>
            !(
              chunk.source === opts.exclude?.source && excluded.has(chunk.externalId.toLowerCase())
            ),
        )
        .map(
          (chunk): RetrievedChunk => ({
            chunkId: chunk.chunkId,
            documentId: chunk.documentId,
            content: chunk.content,
            score: cosine(opts.queryEmbedding, chunk.embedding),
            source: chunk.source,
            title: chunk.title,
            metadata: chunk.metadata,
          }),
        )
        .sort((a, b) => b.score - a.score)
        .slice(0, opts.topK)
        .filter((chunk) => chunk.score >= (opts.minScore ?? 0));
    },
  );

  return {
    embedder,
    embed,
    vectorStore: { similaritySearch },
    similaritySearch,
    /** The chunker of the index worker: a short text is one chunk. */
    chunker: new RecursiveChunker(),
    /** Says which vector the embedder returns for a text. */
    vector(text: string, vector: number[]): void {
      vectors.set(text, vector);
    },
    /** Writes one chunk for the item, as the index worker would; returns the id of the chunk. */
    publish(published: PublishedItem): number {
      const chunkId = chunks.length + 1;
      chunks.push({
        chunkId,
        documentId: chunkId + 100,
        organizationId: published.organizationId ?? organizationId,
        source: "faq",
        externalId: published.item_id,
        title: published.question,
        content: itemContent({
          question: published.question,
          keywords: published.keywords ?? [],
          answer: published.answer,
        }),
        metadata: {
          item_id: published.item_id,
          version_id: VERSION_PUBLISHED,
          sensitive: published.sensitive ?? false,
          category: null,
        },
        embedding: published.vector,
      });
      return chunkId;
    },
  };
}

/** The version every published item of a test has: an id that is in no request. */
export const VERSION_PUBLISHED = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
