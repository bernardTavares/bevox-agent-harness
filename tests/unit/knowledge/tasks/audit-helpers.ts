/**
 * Fakes shared by the tests of the audit report: a search copy in memory
 * whose documents have a version and one or more chunks with vectors, the
 * reader and the vector search over it, and an embedder that knows the
 * vector of every text the test wrote. Every id and every text here is
 * invented.
 */
import { vi } from "vitest";

import type { FaqItemContent, FaqItemReader } from "../../../../src/knowledge/faq-index-store.js";
import { itemContent, itemMetadata } from "../../../../src/knowledge/indexer.js";
import type { AiAuditInReviewItem } from "../../../../src/knowledge/messages.js";
import type {
  Chunker,
  Embedder,
  RetrievedChunk,
  SimilaritySearchOptions,
  VectorStore,
} from "../../../../src/rag/types.js";

import { ORG } from "./helpers.js";

/** The id of the n-th invented item: the right shape for a UUID and nothing else. */
export const itemId = (n: number): string =>
  `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;

/** The id of the n-th invented version. */
export const versionId = (n: number): string =>
  `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;

/** The number of an invented item, from its id. */
export const numberOf = (id: string): number => Number(id.slice(0, 8));

/** Planes of the invented vectors: items of different planes have nothing in common. */
const PLANES = 64;

/**
 * A direction on the n-th plane, at that many degrees: two vectors of one
 * plane score the cosine of the angle between them, and two of different
 * planes score 0.
 */
export function plane(n: number, degrees = 0): number[] {
  const vector = new Array<number>(PLANES * 2).fill(0);
  const angle = (degrees * Math.PI) / 180;
  vector[n * 2] = Math.cos(angle);
  vector[n * 2 + 1] = Math.sin(angle);
  return vector;
}

/**
 * The score of the vector search, written out here on its own: cosine
 * similarity. Plain products and one square root, so that two items score
 * the same whichever of the two is searched for.
 */
function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    aa += x * x;
    bb += y * y;
  }
  return aa === 0 || bb === 0 ? 0 : dot / Math.sqrt(aa * bb);
}

/**
 * The chunker of these tests: one chunk per paragraph, so a text with a blank
 * line in it has two chunks, and a text with none is one chunk, as a short
 * text is for the chunker of the index.
 */
export const paragraphChunker: Chunker = {
  chunk: (content) =>
    content
      .split("\n\n")
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .map((part) => ({ content: part, tokenCount: part.split(/\s+/).length })),
};

/** One published item as the test writes it into the copy. */
export interface AuditPublished {
  item_id: string;
  /** `null`: a document whose chunks carry no version. */
  version_id: string | null;
  question: string;
  answer: string;
  keywords?: string[];
  sensitive?: boolean;
  /** Another organization's, when the test says so. */
  organizationId?: string;
  /** Another source than the FAQ, when the test says so. */
  source?: string;
}

interface StoredDocument {
  organizationId: string;
  source: string;
  itemId: string;
  versionId: string | null;
  question: string;
  content: string;
  sensitive: boolean;
  chunks: Array<{ chunkId: number; content: string; vector: number[] }>;
}

/**
 * A search copy in memory. `publish` writes a document as the index worker
 * would, with the vectors the test gives its chunks, and `review` tells the
 * embedder the vectors of an item that is not in the copy. The embedder
 * refuses a text the test gave no vector for. The vector search ranks the
 * chunks as the store does: by organization and source, leaving out what
 * `exclude` names, best first, `topK` at most and nothing below the minimum
 * score.
 */
export function makeAuditCopy(organizationId = ORG) {
  const vectors = new Map<string, number[]>();
  const documents: StoredDocument[] = [];
  let chunkIds = 0;
  let inFlight = 0;
  let peak = 0;

  /** The chunks of a text, each with the vector the test gave it. */
  const cut = (content: string, given: number[][]) => {
    const pieces = paragraphChunker.chunk(content);
    if (pieces.length !== given.length) {
      throw new Error(
        `the test gave ${given.length} vectors for a text of ${pieces.length} chunks`,
      );
    }
    return pieces.map((piece, index) => {
      const vector = given[index]!;
      vectors.set(piece.content, vector);
      return { content: piece.content, vector };
    });
  };

  const embed = vi.fn<Embedder["embed"]>(async (texts) =>
    texts.map((text) => {
      const vector = vectors.get(text);
      if (vector === undefined) throw new Error("the test gave no vector for a text");
      return vector;
    }),
  );
  const embedder: Embedder = { embed, model: "test-embedder", dim: PLANES * 2 };

  const readItems = vi.fn<FaqItemReader["readItems"]>(async (askedOrganizationId, itemIds) =>
    documents
      .filter(
        (document) =>
          document.organizationId === askedOrganizationId &&
          document.source === "faq" &&
          itemIds.includes(document.itemId),
      )
      .map(
        (document): FaqItemContent => ({
          itemId: document.itemId,
          question: document.question,
          content: document.content,
          sensitive: document.sensitive,
          versionId: document.versionId,
        }),
      )
      // In another order than asked, as a database may answer.
      .reverse(),
  );

  const similaritySearch = vi.fn<VectorStore["similaritySearch"]>(
    async (opts: SimilaritySearchOptions) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        // A turn of the event loop, as a query takes: searches in flight overlap.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const sources = opts.source === undefined ? null : [opts.source].flat();
        const excluded = new Set((opts.exclude?.externalIds ?? []).map((id) => id.toLowerCase()));
        return documents
          .filter((document) => document.organizationId === opts.organizationId)
          .filter((document) => sources === null || sources.includes(document.source))
          .filter(
            (document) =>
              !(
                document.source === opts.exclude?.source &&
                excluded.has(document.itemId.toLowerCase())
              ),
          )
          .flatMap((document) =>
            document.chunks.map(
              (chunk): RetrievedChunk => ({
                chunkId: chunk.chunkId,
                documentId: documents.indexOf(document) + 1,
                content: chunk.content,
                score: cosine(opts.queryEmbedding, chunk.vector),
                source: document.source,
                title: document.question,
                metadata:
                  document.versionId === null
                    ? { item_id: document.itemId, sensitive: document.sensitive, category: null }
                    : itemMetadata({
                        item_id: document.itemId,
                        version_id: document.versionId,
                        sensitive: document.sensitive,
                        category: null,
                      }),
              }),
            ),
          )
          .sort((a, b) => b.score - a.score)
          .slice(0, opts.topK)
          .filter((chunk) => chunk.score >= (opts.minScore ?? 0));
      } finally {
        inFlight -= 1;
      }
    },
  );

  return {
    embedder,
    embed,
    store: { readItems },
    readItems,
    vectorStore: { similaritySearch },
    similaritySearch,
    chunker: paragraphChunker,
    /** The most searches that were running at the same time. */
    peak: () => peak,
    /** Writes the document of an item, with one vector for each chunk of its text. */
    publish(published: AuditPublished, ...given: number[][]): void {
      const content = itemContent({
        question: published.question,
        keywords: published.keywords ?? [],
        answer: published.answer,
      });
      documents.push({
        organizationId: published.organizationId ?? organizationId,
        source: published.source ?? "faq",
        itemId: published.item_id,
        versionId: published.version_id,
        question: published.question,
        content,
        sensitive: published.sensitive ?? false,
        chunks: cut(content, given).map((chunk) => ({ ...chunk, chunkId: ++chunkIds })),
      });
    },
    /** Says which vectors the embedder returns for the chunks of an item in review. */
    review(pending: AiAuditInReviewItem, ...given: number[][]): void {
      cut(itemContent(pending), given);
    },
  };
}

export type AuditCopy = ReturnType<typeof makeAuditCopy>;

/** An item in review, as a request carries it. */
export function inReview(n: number, over: Partial<AiAuditInReviewItem> = {}): AiAuditInReviewItem {
  return {
    item_id: itemId(n),
    version_id: versionId(n),
    question: `Question ${n} of the workshop?`,
    answer: `Answer ${n} of the workshop.`,
    keywords: [],
    category: null,
    sensitive: false,
    ...over,
  };
}

/** A published item, as the test writes it into the copy. */
export function published(n: number, over: Partial<AuditPublished> = {}): AuditPublished {
  return {
    item_id: itemId(n),
    version_id: versionId(n),
    question: `Question ${n} of the workshop?`,
    answer: `Answer ${n} of the workshop.`,
    ...over,
  };
}
