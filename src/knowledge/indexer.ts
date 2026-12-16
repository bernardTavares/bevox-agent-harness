/**
 * Keeps the search copy of the FAQ in step with what the backend publishes
 * (contract 1.3.0): `index.upsert`, `index.delete` and `index.reconcile`.
 *
 * One document per item: source `faq`, external id = the item id, title =
 * the question, text = `itemContent`. The `metadata` of the document and of
 * every chunk carries `item_id`, `version_id`, `sensitive` and `category`
 * (the search returns the metadata of the chunk); the document also carries
 * the `revision`.
 *
 * Rules:
 *  - Never backwards. A request with a revision lower than the one the copy
 *    holds for the item changes nothing (`applied: false`). An equal
 *    revision applies: the same state sent again.
 *  - Same content, no work. A live document with the same content hash is
 *    not chunked or embedded again; only its metadata is updated, and only
 *    when it changed.
 *  - A delete leaves a tombstone with the revision, so an older upsert that
 *    arrives late is refused.
 *  - A reconcile forgets the revisions of the items it keeps: a document
 *    without a revision accepts any.
 *
 * The vectors are computed before any write, with no transaction open
 * during the provider call. The write is one transaction that the store
 * serializes per item, and the revision is read again inside it. So a
 * failure leaves the copy as it was: never a document whose hash says
 * "current" with the chunks of older content.
 */
import { sha256 } from "../rag/embedder.js";
import type { Chunker, Embedder } from "../rag/types.js";

import type {
  FaqChunkInput,
  FaqDocumentState,
  FaqIndexStore,
  FaqItemTransaction,
} from "./faq-index-store.js";
import {
  KNOWLEDGE_ERROR_MESSAGES,
  type IndexDeletePayload,
  type IndexUpsertPayload,
} from "./messages.js";

export interface KnowledgeIndexer {
  upsert(
    organizationId: string,
    item: IndexUpsertPayload,
  ): Promise<{ chunks: number; reembedded: boolean; applied: boolean }>;
  delete(
    organizationId: string,
    item: IndexDeletePayload,
  ): Promise<{ deleted: boolean; applied: boolean }>;
  reconcile(organizationId: string, keep: readonly string[]): Promise<{ deleted: number }>;
}

/**
 * The text the search uses for an item: the question, the keywords and the
 * answer, one part per line. A published item always has an answer. An item
 * in review of an audit report (contract 1.6.0) may have none yet: its text
 * is then the same without the answer.
 */
export function itemContent(
  item: Pick<IndexUpsertPayload, "question" | "keywords"> & { answer: string | null },
): string {
  const parts = [item.question];
  if (item.keywords.length > 0) parts.push(item.keywords.join(", "));
  if (item.answer !== null) parts.push(item.answer);
  return parts.join("\n");
}

/**
 * A request that failed in the embedder or in the store. The message is the
 * fixed sentence of the code, never the text of the provider or of the
 * database; that error is kept apart, in `cause`.
 */
export class KnowledgeIndexError extends Error {
  constructor(
    readonly code: "embedding_failed" | "store_failed",
    cause?: unknown,
  ) {
    super(KNOWLEDGE_ERROR_MESSAGES[code], { cause });
    this.name = "KnowledgeIndexError";
  }
}

export interface FaqKnowledgeIndexerDeps {
  store: FaqIndexStore;
  /** The chunker of the CLI ingest: `RecursiveChunker` with its defaults. */
  chunker: Chunker;
  /** The embedder the retriever uses, so the vectors compare. */
  embedder: Embedder;
}

/**
 * The metadata the document and every chunk of an item carry. An evaluation
 * round in review writes the same on the chunks of a pending change, which
 * it keeps in memory only.
 */
export function itemMetadata(
  item: Pick<IndexUpsertPayload, "item_id" | "version_id" | "sensitive" | "category">,
): Record<string, unknown> {
  return {
    item_id: item.item_id,
    version_id: item.version_id,
    sensitive: item.sensitive,
    category: item.category,
  };
}

/** The copy already holds a newer revision of the item than the request's. */
function holdsNewer(state: FaqDocumentState | null, revision: number): boolean {
  return state !== null && state.revision !== null && state.revision > revision;
}

/** The copy holds a live document with this very text. */
function holdsContent(state: FaqDocumentState | null, contentHash: string): boolean {
  return state !== null && !state.deleted && state.contentHash === contentHash;
}

/** Chunks a search can find for the item: a tombstone has none. */
function liveChunks(state: FaqDocumentState | null): number {
  return state === null || state.deleted ? 0 : state.chunks;
}

/** The transaction found other content and has no vectors to write. */
const NEEDS_VECTORS = Symbol("needs-vectors");

type UpsertOutcome = { chunks: number; reembedded: boolean; applied: boolean };

export class FaqKnowledgeIndexer implements KnowledgeIndexer {
  private readonly store: FaqIndexStore;
  private readonly chunker: Chunker;
  private readonly embedder: Embedder;

  constructor(deps: FaqKnowledgeIndexerDeps) {
    this.store = deps.store;
    this.chunker = deps.chunker;
    this.embedder = deps.embedder;
  }

  async upsert(organizationId: string, item: IndexUpsertPayload): Promise<UpsertOutcome> {
    const content = itemContent(item);
    const contentHash = sha256(content);

    // A first look, with no lock: is there anything to do, and does it need
    // vectors? The answer is only a hint; the transaction below decides.
    const seen = await this.inStore(() => this.store.read(organizationId, item.item_id));
    if (holdsNewer(seen, item.revision)) {
      return { chunks: liveChunks(seen), reembedded: false, applied: false };
    }

    let chunks = holdsContent(seen, contentHash) ? null : await this.prepare(content, item);
    for (;;) {
      const prepared = chunks;
      const outcome = await this.inStore(() =>
        this.store.withItem(organizationId, item.item_id, (tx) =>
          this.write(tx, item, content, contentHash, prepared),
        ),
      );
      if (outcome !== NEEDS_VECTORS) return outcome;
      // The content changed between the first look and the transaction, which
      // wrote nothing. Compute the vectors, again outside any transaction:
      // with them the next transaction always ends.
      chunks = await this.prepare(content, item);
    }
  }

  async delete(
    organizationId: string,
    item: IndexDeletePayload,
  ): Promise<{ deleted: boolean; applied: boolean }> {
    return this.inStore(() =>
      this.store.withItem(organizationId, item.item_id, async (tx) => {
        const current = await tx.read();
        if (holdsNewer(current, item.revision)) return { deleted: false, applied: false };

        const wasLive = current !== null && !current.deleted;
        if (current !== null && !wasLive && current.revision === item.revision) {
          // The same delete again: the tombstone is already there.
          return { deleted: false, applied: true };
        }
        const documentId = await tx.putDocument({
          title: null,
          content: "",
          contentHash: "",
          metadata: { item_id: item.item_id, revision: item.revision, deleted: true },
        });
        if (wasLive) await tx.replaceChunks(documentId, []);
        return { deleted: wasLive, applied: true };
      }),
    );
  }

  async reconcile(organizationId: string, keep: readonly string[]): Promise<{ deleted: number }> {
    const deleted = await this.inStore(() => this.store.reconcile(organizationId, keep));
    return { deleted };
  }

  /** The write of an upsert, inside the transaction of the item. */
  private async write(
    tx: FaqItemTransaction,
    item: IndexUpsertPayload,
    content: string,
    contentHash: string,
    chunks: FaqChunkInput[] | null,
  ): Promise<UpsertOutcome | typeof NEEDS_VECTORS> {
    const current = await tx.read();
    if (holdsNewer(current, item.revision)) {
      return { chunks: liveChunks(current), reembedded: false, applied: false };
    }

    const metadata = itemMetadata(item);
    const documentMetadata = { ...metadata, revision: item.revision };

    if (current !== null && holdsContent(current, contentHash)) {
      const itemChanged =
        current.metadata["version_id"] !== item.version_id ||
        current.metadata["sensitive"] !== item.sensitive ||
        (current.metadata["category"] ?? null) !== item.category;
      if (itemChanged || current.revision !== item.revision) {
        await tx.setDocumentMetadata(current.id, documentMetadata);
      }
      // The chunks carry no revision: they change only with the item.
      if (itemChanged) await tx.setChunkMetadata(current.id, metadata);
      return { chunks: current.chunks, reembedded: false, applied: true };
    }

    if (chunks === null) return NEEDS_VECTORS;

    const documentId = await tx.putDocument({
      title: item.question,
      content,
      contentHash,
      metadata: documentMetadata,
    });
    await tx.replaceChunks(documentId, chunks);
    return { chunks: chunks.length, reembedded: true, applied: true };
  }

  /** Chunks the text and computes one vector per chunk. No transaction is open here. */
  private async prepare(content: string, item: IndexUpsertPayload): Promise<FaqChunkInput[]> {
    const pieces = this.chunker.chunk(content);
    if (pieces.length === 0) return [];

    let embeddings: number[][];
    try {
      embeddings = await this.embedder.embed(pieces.map((piece) => piece.content));
    } catch (err) {
      throw new KnowledgeIndexError("embedding_failed", err);
    }
    if (embeddings.length !== pieces.length) {
      throw new KnowledgeIndexError("embedding_failed");
    }

    const metadata = itemMetadata(item);
    return pieces.map((piece, index) => ({
      content: piece.content,
      tokenCount: piece.tokenCount,
      embedding: embeddings[index],
      embeddingModel: this.embedder.model,
      metadata,
    }));
  }

  /** Runs a call of the store; its failure is a `store_failed`. */
  private async inStore<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof KnowledgeIndexError) throw err;
      throw new KnowledgeIndexError("store_failed", err);
    }
  }
}
