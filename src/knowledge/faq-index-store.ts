/**
 * The search copy of the FAQ in Postgres (contract 1.3.0).
 *
 * One `rag_documents` row per item (source `faq`, external id = the item id)
 * and its `rag_chunks`: the same tables the retriever searches. The backend
 * owns the content; this copy only follows it.
 *
 * This store is the SQL and nothing else. What to write, and when a request
 * changes nothing, is decided by `FaqKnowledgeIndexer` (`./indexer.ts`).
 *
 * Every statement is scoped by organization and by the source `faq`: another
 * organization and another source are never read or written.
 *
 * The revision of an item lives in the `metadata` of its document
 * (`metadata.revision`). A deleted item keeps its row as a tombstone: empty
 * text, empty hash, no chunks, `metadata.deleted = true`. A tombstone has no
 * chunk, so no search ever finds it.
 *
 * The tasks that call a model (contract 1.4.0) read the copy and never write
 * it: `readItems` gives them the text of the items a search found, and
 * `readQuestions` (contract 1.5.0) the questions of published items, which
 * is what the base covers. An item read also says at which version the copy
 * holds it (contract 1.6.0): an audit report reads a published item only at
 * the version the backend names.
 */
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";

import { toVectorLiteral } from "../rag/embedder.js";

import { isSensitiveChunk } from "./signals.js";

/** `rag_documents.source` of every document this store reads or writes. */
export const FAQ_SOURCE = "faq";

/** What the copy holds for one item. */
export interface FaqDocumentState {
  /** `rag_documents.id`. */
  id: number;
  /** sha256 of the indexed text; empty on a tombstone. */
  contentHash: string;
  metadata: Record<string, unknown>;
  /**
   * Revision of the item the copy holds. `null` when it holds none: a
   * document put there by hand, or one a reconcile kept.
   */
  revision: number | null;
  /** A tombstone: the item was deleted and the row only keeps its revision. */
  deleted: boolean;
  /** How many chunks the document has. */
  chunks: number;
}

export interface FaqDocumentInput {
  title: string | null;
  content: string;
  contentHash: string;
  metadata: Record<string, unknown>;
}

/** One chunk of a document; its position in the list is its index. */
export interface FaqChunkInput {
  content: string;
  tokenCount: number;
  embedding: number[];
  embeddingModel: string;
  metadata: Record<string, unknown>;
}

/** The statements one transaction over one item can run. */
export interface FaqItemTransaction {
  /** What the copy holds for the item now, read under the lock. */
  read(): Promise<FaqDocumentState | null>;
  /** Inserts or replaces the document of the item; returns its id. */
  putDocument(document: FaqDocumentInput): Promise<number>;
  /** Removes every chunk of the document and inserts the given ones. */
  replaceChunks(documentId: number, chunks: readonly FaqChunkInput[]): Promise<void>;
  setDocumentMetadata(documentId: number, metadata: Record<string, unknown>): Promise<void>;
  /** Sets the same metadata on every chunk of the document. */
  setChunkMetadata(documentId: number, metadata: Record<string, unknown>): Promise<void>;
}

export interface FaqIndexStore {
  /** What the copy holds for the item, read outside any transaction. */
  read(organizationId: string, itemId: string): Promise<FaqDocumentState | null>;
  /**
   * Runs `work` in one transaction that no other writer of the same item
   * shares: it commits when `work` returns and rolls everything back when it
   * throws.
   */
  withItem<T>(
    organizationId: string,
    itemId: string,
    work: (tx: FaqItemTransaction) => Promise<T>,
  ): Promise<T>;
  /**
   * Removes every `faq` document of the organization whose item is not in
   * `keep` and forgets the revision of the ones that stay. Returns how many
   * documents were removed.
   */
  reconcile(organizationId: string, keep: readonly string[]): Promise<number>;
}

/** What the copy holds of one live item: all a task that shows items to a model needs. */
export interface FaqItemContent {
  itemId: string;
  /** The title of the document: the question. Empty for a document that has none. */
  question: string;
  /** The whole indexed text: the question, the keywords and the answer. */
  content: string;
  /** Marked sensitive: only `metadata.sensitive === true`, as the search reads it. */
  sensitive: boolean;
  /**
   * The version of the item the copy holds: the `version_id` in the metadata
   * of its chunks, which is what a search returns. `null` when the copy has
   * none: a document put there by hand, or chunks that do not all carry the
   * same one.
   */
  versionId: string | null;
}

/** The reading side of the copy, for the tasks that show published items to a model. */
export interface FaqItemReader {
  /**
   * The live items among `itemIds`, in no particular order: an item the copy
   * never saw, and a deleted one (a tombstone has no chunks), are left out.
   */
  readItems(organizationId: string, itemIds: readonly string[]): Promise<FaqItemContent[]>;
  /**
   * The questions of up to `limit` live items of the organization, the ones
   * written last first: the title of each document that has one. A deleted
   * item is not one of them (a tombstone has no chunks and no title).
   */
  readQuestions(organizationId: string, limit: number): Promise<string[]>;
}

interface DocumentRow {
  id: string | number;
  content_hash: string;
  metadata: Record<string, unknown> | null;
  chunks: string | number;
}

const READ_SQL = `SELECT d.id,
                         d.content_hash,
                         d.metadata,
                         (SELECT COUNT(*) FROM rag_chunks c WHERE c.document_id = d.id) AS chunks
                    FROM rag_documents d
                   WHERE d.organization_id = $1
                     AND d.source = $2
                     AND d.external_id = $3`;

interface ItemRow {
  item_id: string;
  title: string | null;
  content: string;
  metadata: Record<string, unknown> | null;
  version_id: string | null;
}

// A document counts while it has chunks, which is what a search can find.
// Its version is the one its chunks carry, when every chunk carries the same.
const READ_ITEMS_SQL = `SELECT d.external_id AS item_id,
                               d.title,
                               d.content,
                               d.metadata,
                               (SELECT CASE WHEN COUNT(DISTINCT c.metadata->>'version_id') = 1
                                             AND COUNT(c.metadata->>'version_id') = COUNT(*)
                                            THEN MIN(c.metadata->>'version_id')
                                       END
                                  FROM rag_chunks c
                                 WHERE c.document_id = d.id) AS version_id
                          FROM rag_documents d
                         WHERE d.organization_id = $1
                           AND d.source = $2
                           AND d.external_id = ANY($3::text[])
                           AND EXISTS (SELECT 1 FROM rag_chunks c WHERE c.document_id = d.id)`;

// As in READ_ITEMS_SQL, a document counts while it has chunks. The order is
// only there so that the same copy gives the same list.
const READ_QUESTIONS_SQL = `SELECT d.title
                              FROM rag_documents d
                             WHERE d.organization_id = $1
                               AND d.source = $2
                               AND d.title IS NOT NULL
                               AND d.title <> ''
                               AND EXISTS (SELECT 1 FROM rag_chunks c WHERE c.document_id = d.id)
                             ORDER BY d.updated_at DESC, d.id DESC
                             LIMIT $3`;

/** The pool, outside a transaction, or the client of one. */
interface Queryable {
  query<R extends QueryResultRow>(text: string, values: unknown[]): Promise<QueryResult<R>>;
}

async function readDocument(
  db: Queryable,
  organizationId: string,
  itemId: string,
): Promise<FaqDocumentState | null> {
  const result = await db.query<DocumentRow>(READ_SQL, [organizationId, FAQ_SOURCE, itemId]);
  const row = result.rows[0];
  if (!row) return null;
  const metadata = row.metadata ?? {};
  const revision = metadata["revision"];
  return {
    // BIGSERIAL and COUNT(*) come back from the driver as strings.
    id: Number(row.id),
    contentHash: row.content_hash,
    metadata,
    revision: typeof revision === "number" && Number.isInteger(revision) ? revision : null,
    deleted: metadata["deleted"] === true,
    chunks: Number(row.chunks),
  };
}

/** The key of the advisory locks of one organization's FAQ copy. */
function lockScope(organizationId: string): string {
  return `${FAQ_SOURCE}:${organizationId}`;
}

class PgFaqItemTransaction implements FaqItemTransaction {
  constructor(
    private readonly client: PoolClient,
    private readonly organizationId: string,
    private readonly itemId: string,
  ) {}

  read(): Promise<FaqDocumentState | null> {
    return readDocument(this.client, this.organizationId, this.itemId);
  }

  async putDocument(document: FaqDocumentInput): Promise<number> {
    const result = await this.client.query<{ id: string | number }>(
      `INSERT INTO rag_documents
         (organization_id, source, external_id, title, content, content_hash, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (organization_id, source, external_id) DO UPDATE
         SET title = EXCLUDED.title,
             content = EXCLUDED.content,
             content_hash = EXCLUDED.content_hash,
             metadata = EXCLUDED.metadata,
             updated_at = NOW()
       RETURNING id`,
      [
        this.organizationId,
        FAQ_SOURCE,
        this.itemId,
        document.title,
        document.content,
        document.contentHash,
        JSON.stringify(document.metadata),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("PgFaqIndexStore.putDocument: no row returned");
    return Number(row.id);
  }

  async replaceChunks(documentId: number, chunks: readonly FaqChunkInput[]): Promise<void> {
    await this.client.query(
      "DELETE FROM rag_chunks WHERE document_id = $1 AND organization_id = $2",
      [documentId, this.organizationId],
    );
    for (const [index, chunk] of chunks.entries()) {
      await this.client.query(
        `INSERT INTO rag_chunks
           (document_id, organization_id, chunk_index, content, token_count,
            embedding, embedding_model, metadata)
         VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8::jsonb)`,
        [
          documentId,
          this.organizationId,
          index,
          chunk.content,
          chunk.tokenCount,
          toVectorLiteral(chunk.embedding),
          chunk.embeddingModel,
          JSON.stringify(chunk.metadata),
        ],
      );
    }
  }

  async setDocumentMetadata(documentId: number, metadata: Record<string, unknown>): Promise<void> {
    await this.client.query(
      `UPDATE rag_documents
          SET metadata = $1::jsonb, updated_at = NOW()
        WHERE id = $2 AND organization_id = $3 AND source = $4`,
      [JSON.stringify(metadata), documentId, this.organizationId, FAQ_SOURCE],
    );
  }

  async setChunkMetadata(documentId: number, metadata: Record<string, unknown>): Promise<void> {
    await this.client.query(
      `UPDATE rag_chunks
          SET metadata = $1::jsonb
        WHERE document_id = $2 AND organization_id = $3`,
      [JSON.stringify(metadata), documentId, this.organizationId],
    );
  }
}

export class PgFaqIndexStore implements FaqIndexStore, FaqItemReader {
  constructor(private readonly pool: Pool) {}

  read(organizationId: string, itemId: string): Promise<FaqDocumentState | null> {
    return readDocument(this.pool, organizationId, itemId);
  }

  async readItems(organizationId: string, itemIds: readonly string[]): Promise<FaqItemContent[]> {
    if (itemIds.length === 0) return [];
    const result = await this.pool.query<ItemRow>(READ_ITEMS_SQL, [
      organizationId,
      FAQ_SOURCE,
      [...itemIds],
    ]);
    return result.rows.map((row) => ({
      itemId: row.item_id,
      question: row.title ?? "",
      content: row.content,
      sensitive: isSensitiveChunk(row),
      versionId:
        typeof row.version_id === "string" && row.version_id !== "" ? row.version_id : null,
    }));
  }

  async readQuestions(organizationId: string, limit: number): Promise<string[]> {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    const result = await this.pool.query<{ title: string }>(READ_QUESTIONS_SQL, [
      organizationId,
      FAQ_SOURCE,
      limit,
    ]);
    return result.rows.map((row) => row.title);
  }

  withItem<T>(
    organizationId: string,
    itemId: string,
    work: (tx: FaqItemTransaction) => Promise<T>,
  ): Promise<T> {
    return this.transaction(async (client) => {
      // Writers of the same item wait for each other here. The lock ends
      // with the transaction. The two-key form keeps these locks apart from
      // the single-key advisory locks other parts of the harness take.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
        lockScope(organizationId),
        itemId,
      ]);
      return work(new PgFaqItemTransaction(client, organizationId, itemId));
    });
  }

  reconcile(organizationId: string, keep: readonly string[]): Promise<number> {
    const items = [...keep];
    return this.transaction(async (client) => {
      // One reconcile of an organization at a time: two of them with
      // different lists would wait on each other's rows.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [
        lockScope(organizationId),
      ]);
      // `external_id <> ALL('{}')` is true: an empty keep removes them all.
      const removed = await client.query(
        `DELETE FROM rag_documents
          WHERE organization_id = $1
            AND source = $2
            AND (external_id IS NULL OR external_id <> ALL($3::text[]))`,
        [organizationId, FAQ_SOURCE, items],
      );
      await client.query(
        `UPDATE rag_documents
            SET metadata = metadata - 'revision'::text, updated_at = NOW()
          WHERE organization_id = $1
            AND source = $2
            AND external_id = ANY($3::text[])
            AND metadata ? 'revision'`,
        [organizationId, FAQ_SOURCE, items],
      );
      return removed.rowCount ?? 0;
    });
  }

  /**
   * BEGIN, the work, COMMIT, on a dedicated client so no other user of the
   * pool can get between the statements. Any failure rolls everything back.
   */
  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
