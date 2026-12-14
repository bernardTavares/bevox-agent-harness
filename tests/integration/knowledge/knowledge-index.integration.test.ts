/**
 * Knowledge queues, end to end (contract 1.3.0): a request put on the
 * requests queue changes the search copy in Postgres, the retriever sees the
 * change and a result arrives on the results queue.
 *
 * Real Postgres with pgvector and real Redis (testcontainers), the real
 * worker, indexer and store. Only the embedder is a test one: 1536
 * dimensions derived from the words of the text, so equal texts get equal
 * vectors and a query equal to a question ranks its item first. No provider
 * is called.
 *
 * Skipped unless RUN_INTEGRATION=1 (requires Docker).
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Queue, Worker } from "bullmq";
import { Pool } from "pg";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startKnowledgeWorker } from "../../../src/integration/knowledge-queue.js";
import { FAQ_SOURCE, PgFaqIndexStore } from "../../../src/knowledge/faq-index-store.js";
import {
  FaqKnowledgeIndexer,
  KnowledgeIndexError,
  itemContent,
} from "../../../src/knowledge/indexer.js";
import {
  knowledgeResultSchema,
  type IndexUpsertPayload,
  type KnowledgeResult,
} from "../../../src/knowledge/messages.js";
import { RecursiveChunker } from "../../../src/rag/chunker.js";
import { sha256 } from "../../../src/rag/embedder.js";
import { RagRetriever } from "../../../src/rag/retriever.js";
import type { Embedder } from "../../../src/rag/types.js";
import { PgVectorStore } from "../../../src/rag/vector-store.js";
import { setupInfra } from "../../helpers/integration-setup.js";

const RUN = process.env.RUN_INTEGRATION === "1";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

const DIM = 1536;

/** One dimension per word (hashed): texts that share words point the same way. */
function wordVector(text: string, dim = DIM): number[] {
  const vector = new Array<number>(dim).fill(0);
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!word) continue;
    let hash = 2166136261;
    for (let i = 0; i < word.length; i++) {
      hash ^= word.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const index = (hash >>> 0) % dim;
    vector[index] = (vector[index] ?? 0) + 1;
  }
  return vector;
}

class WordEmbedder implements Embedder {
  readonly model = "test-word-embedder";
  readonly dim = DIM;
  /** How many times `embed` was called. */
  calls = 0;

  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    return texts.map((text) => wordVector(text));
  }
}

interface DocumentRow {
  id: string;
  title: string | null;
  content: string;
  content_hash: string;
  metadata: Record<string, unknown>;
}

interface ChunkRow {
  chunk_index: number;
  content: string;
  embedding_model: string | null;
  metadata: Record<string, unknown>;
}

describe.skipIf(!RUN)("knowledge index (integration)", () => {
  const REQUESTS_QUEUE = "test.knowledge.requests";
  const RESULTS_QUEUE = "test.knowledge.results";

  let pool: Pool;
  let teardown: () => Promise<void>;
  let requests: Queue;
  let resultsQueue: Queue<KnowledgeResult>;
  let knowledgeWorker: Worker;
  let resultsConsumer: Worker<KnowledgeResult>;
  let embedder: WordEmbedder;
  let indexer: FaqKnowledgeIndexer;
  let retriever: RagRetriever;

  /** Results by request id, and who is waiting for one. */
  const arrived = new Map<string, { name: string; data: KnowledgeResult }>();
  const waiting = new Map<string, (result: { name: string; data: KnowledgeResult }) => void>();

  beforeAll(async () => {
    const infra = await setupInfra({
      migrationsDir: join(__dirname, "..", "..", "..", "migrations"),
    });
    pool = new Pool({ connectionString: infra.databaseUrl });
    const connection = { url: infra.redisUrl };

    embedder = new WordEmbedder();
    indexer = new FaqKnowledgeIndexer({
      store: new PgFaqIndexStore(pool),
      chunker: new RecursiveChunker(),
      embedder,
    });
    // The search the runtime uses: the same embedder, the generic store.
    retriever = new RagRetriever(embedder, new PgVectorStore(pool));

    requests = new Queue(REQUESTS_QUEUE, { connection });
    resultsQueue = new Queue<KnowledgeResult>(RESULTS_QUEUE, { connection });

    // The backend's side of the results queue.
    resultsConsumer = new Worker<KnowledgeResult>(
      RESULTS_QUEUE,
      async (job) => {
        const result = { name: job.name, data: job.data };
        const resolve = waiting.get(job.data.request_id);
        if (resolve) {
          waiting.delete(job.data.request_id);
          resolve(result);
        } else {
          arrived.set(job.data.request_id, result);
        }
      },
      { connection },
    );

    knowledgeWorker = startKnowledgeWorker({
      connection,
      requestsQueueName: REQUESTS_QUEUE,
      indexer,
      results: resultsQueue,
      logger: pino({ level: "silent" }),
      concurrency: 2,
    });

    teardown = async () => {
      await knowledgeWorker.close();
      await resultsConsumer.close();
      await requests.close();
      await resultsQueue.close();
      await pool.end();
      await infra.teardown();
    };
  }, 240_000);

  afterAll(async () => {
    if (teardown) await teardown();
  }, 60_000);

  /** Waits for the result of a request on the results queue. */
  function resultOf(requestId: string): Promise<{ name: string; data: KnowledgeResult }> {
    const already = arrived.get(requestId);
    if (already) {
      arrived.delete(requestId);
      return Promise.resolve(already);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(requestId);
        reject(new Error(`no result for request ${requestId} within 20s`));
      }, 20_000);
      waiting.set(requestId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  /** Puts a request on the requests queue, as the backend does, and waits for its result. */
  async function send(
    organizationId: string,
    kind: string,
    payload: unknown,
  ): Promise<{ name: string; data: KnowledgeResult }> {
    const requestId = randomUUID();
    await requests.add(
      kind,
      { request_id: requestId, organization_id: organizationId, kind, payload },
      { attempts: 1, removeOnComplete: { age: 3600 }, removeOnFail: { age: 86400 } },
    );
    const result = await resultOf(requestId);
    expect(knowledgeResultSchema.safeParse(result.data).success).toBe(true);
    expect(result.data.request_id).toBe(requestId);
    expect(result.data.organization_id).toBe(organizationId);
    expect(result.data.kind).toBe(kind);
    return result;
  }

  function upsertPayload(over: Partial<IndexUpsertPayload> = {}): IndexUpsertPayload {
    return {
      item_id: randomUUID(),
      version_id: randomUUID(),
      revision: 1,
      question: "What are the opening hours of the clinic?",
      answer: "Monday to Friday, from nine to six.",
      keywords: ["hours", "schedule"],
      category: "General",
      sensitive: false,
      ...over,
    };
  }

  async function documentOf(organizationId: string, itemId: string): Promise<DocumentRow | null> {
    const result = await pool.query<DocumentRow>(
      `SELECT id, title, content, content_hash, metadata
         FROM rag_documents
        WHERE organization_id = $1 AND source = $2 AND external_id = $3`,
      [organizationId, FAQ_SOURCE, itemId],
    );
    return result.rows[0] ?? null;
  }

  async function chunksOf(documentId: string): Promise<ChunkRow[]> {
    const result = await pool.query<ChunkRow>(
      `SELECT chunk_index, content, embedding_model, metadata
         FROM rag_chunks
        WHERE document_id = $1
        ORDER BY chunk_index`,
      [documentId],
    );
    return result.rows;
  }

  /** The items a search of the FAQ finds for a query, best first. */
  async function search(organizationId: string, query: string): Promise<string[]> {
    const found = await retriever.retrieve({
      query,
      organizationId,
      source: FAQ_SOURCE,
      topK: 10,
    });
    return found.map((chunk) => chunk.metadata["item_id"] as string);
  }

  it("an index.upsert becomes a document with chunks that the search finds, and a done result arrives", async () => {
    const organizationId = randomUUID();
    const item = upsertPayload({ sensitive: true, category: "Billing" });
    // Another item of the organization, about something else.
    await send(
      organizationId,
      "index.upsert",
      upsertPayload({
        question: "How do I cancel a subscription?",
        answer: "Write to support and ask for the cancellation.",
        keywords: ["cancel"],
      }),
    );

    const { name, data } = await send(organizationId, "index.upsert", item);

    expect(name).toBe("index.upsert");
    expect(data).toMatchObject({
      status: "done",
      result: {
        item_id: item.item_id,
        version_id: item.version_id,
        chunks: 1,
        reembedded: true,
        applied: true,
      },
    });

    const document = await documentOf(organizationId, item.item_id);
    expect(document).toMatchObject({
      title: item.question,
      content: itemContent(item),
      content_hash: sha256(itemContent(item)),
      metadata: {
        item_id: item.item_id,
        version_id: item.version_id,
        sensitive: true,
        category: "Billing",
        revision: 1,
      },
    });
    const chunks = await chunksOf(document!.id);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      chunk_index: 0,
      content: itemContent(item),
      embedding_model: embedder.model,
      metadata: {
        item_id: item.item_id,
        version_id: item.version_id,
        sensitive: true,
        category: "Billing",
      },
    });

    // The search the runtime uses: a query equal to the question ranks the
    // item first, and the chunk carries what the runtime reads.
    const found = await retriever.retrieve({
      query: item.question,
      organizationId,
      source: FAQ_SOURCE,
      topK: 5,
    });
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect(found[0]?.metadata).toEqual({
      item_id: item.item_id,
      version_id: item.version_id,
      sensitive: true,
      category: "Billing",
    });
    expect(found[0]?.source).toBe(FAQ_SOURCE);
    expect(found[0]?.title).toBe(item.question);
    expect(found[0]?.score).toBeGreaterThan(found[1]?.score ?? 1);
  }, 60_000);

  it("the same request again does not call the embedder again", async () => {
    const organizationId = randomUUID();
    const item = upsertPayload();
    await send(organizationId, "index.upsert", item);
    const before = await documentOf(organizationId, item.item_id);
    const chunksBefore = await pool.query<{ id: string }>(
      "SELECT id FROM rag_chunks WHERE document_id = $1",
      [before!.id],
    );
    const calls = embedder.calls;

    const { data } = await send(organizationId, "index.upsert", item);

    expect(data).toMatchObject({
      status: "done",
      result: { chunks: 1, reembedded: false, applied: true },
    });
    expect(embedder.calls).toBe(calls);
    // The very same chunk rows are still there.
    const chunksAfter = await pool.query<{ id: string }>(
      "SELECT id FROM rag_chunks WHERE document_id = $1",
      [before!.id],
    );
    expect(chunksAfter.rows).toEqual(chunksBefore.rows);

    // The same text with another version and marked sensitive: only the
    // metadata changes, on the document and on its chunks.
    const nextVersion = randomUUID();
    const again = await send(organizationId, "index.upsert", {
      ...item,
      version_id: nextVersion,
      revision: 2,
      sensitive: true,
    });
    expect(again.data).toMatchObject({ result: { reembedded: false, applied: true } });
    expect(embedder.calls).toBe(calls);
    const after = await documentOf(organizationId, item.item_id);
    expect(after?.metadata).toMatchObject({
      version_id: nextVersion,
      sensitive: true,
      revision: 2,
    });
    const chunks = await chunksOf(after!.id);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.metadata).toMatchObject({ version_id: nextVersion, sensitive: true });
  }, 60_000);

  it("an upsert with new text replaces the old chunks", async () => {
    const organizationId = randomUUID();
    const item = upsertPayload();
    await send(organizationId, "index.upsert", item);

    const next: IndexUpsertPayload = {
      ...item,
      version_id: randomUUID(),
      revision: 2,
      answer: "Every day, including holidays, from eight to eight.",
    };
    const { data } = await send(organizationId, "index.upsert", next);

    expect(data).toMatchObject({
      status: "done",
      result: { chunks: 1, reembedded: true, applied: true },
    });
    const document = await documentOf(organizationId, item.item_id);
    expect(document?.content).toBe(itemContent(next));
    expect(document?.metadata).toMatchObject({ version_id: next.version_id, revision: 2 });
    const chunks = await chunksOf(document!.id);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain("including holidays");
    expect(chunks[0]?.content).not.toContain("Monday to Friday");
    // One document for the item, and no chunk of the old text anywhere.
    const documents = await pool.query(
      "SELECT 1 FROM rag_documents WHERE organization_id = $1 AND source = $2",
      [organizationId, FAQ_SOURCE],
    );
    expect(documents.rowCount).toBe(1);
    const old = await pool.query(
      "SELECT 1 FROM rag_chunks WHERE organization_id = $1 AND content LIKE '%Monday to Friday%'",
      [organizationId],
    );
    expect(old.rowCount).toBe(0);
  }, 60_000);

  it("index.delete takes the item out of the search and leaves a tombstone; an older upsert is refused", async () => {
    const organizationId = randomUUID();
    const item = upsertPayload({ revision: 3 });
    await send(organizationId, "index.upsert", item);
    expect(await search(organizationId, item.question)).toContain(item.item_id);

    const removed = await send(organizationId, "index.delete", {
      item_id: item.item_id,
      revision: 5,
    });

    expect(removed.name).toBe("index.delete");
    expect(removed.data).toMatchObject({
      status: "done",
      result: { item_id: item.item_id, deleted: true, applied: true },
    });
    expect(await search(organizationId, item.question)).not.toContain(item.item_id);
    const tombstone = await documentOf(organizationId, item.item_id);
    expect(tombstone).toMatchObject({ title: null, content: "", content_hash: "" });
    expect(tombstone?.metadata).toEqual({ item_id: item.item_id, revision: 5, deleted: true });
    expect(await chunksOf(tombstone!.id)).toEqual([]);

    // An upsert created before the delete arrives late: it changes nothing.
    const calls = embedder.calls;
    const late = await send(organizationId, "index.upsert", { ...item, revision: 4 });

    expect(late.data).toMatchObject({
      status: "done",
      result: { chunks: 0, reembedded: false, applied: false },
    });
    expect(embedder.calls).toBe(calls);
    expect(await search(organizationId, item.question)).not.toContain(item.item_id);
    expect((await documentOf(organizationId, item.item_id))?.metadata).toEqual({
      item_id: item.item_id,
      revision: 5,
      deleted: true,
    });

    // A delete of an item the copy never saw leaves a tombstone too.
    const unseen = randomUUID();
    const neverSeen = await send(organizationId, "index.delete", { item_id: unseen, revision: 2 });
    expect(neverSeen.data).toMatchObject({ result: { deleted: false, applied: true } });
    expect((await documentOf(organizationId, unseen))?.metadata).toEqual({
      item_id: unseen,
      revision: 2,
      deleted: true,
    });

    // A newer upsert brings the item back.
    const back = await send(organizationId, "index.upsert", { ...item, revision: 6 });
    expect(back.data).toMatchObject({
      result: { chunks: 1, reembedded: true, applied: true },
    });
    expect(await search(organizationId, item.question)).toContain(item.item_id);
    expect((await documentOf(organizationId, item.item_id))?.metadata).not.toHaveProperty(
      "deleted",
    );
  }, 60_000);

  it("index.reconcile removes what is not in keep, only in its organization and source, and forgets revisions", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const kept = upsertPayload({ revision: 7 });
    const dropped = upsertPayload({
      question: "Where can I park the car?",
      answer: "There is a garage next door.",
      keywords: ["parking"],
    });
    await send(organizationId, "index.upsert", kept);
    await send(organizationId, "index.upsert", dropped);
    // A tombstone, which is not in keep either.
    const deletedItem = randomUUID();
    await send(organizationId, "index.delete", { item_id: deletedItem, revision: 2 });

    // Put there by hand: a faq document with another external id, a document
    // of another source, and a faq document of another organization.
    const byHand = new PgVectorStore(pool);
    const handFaq = await byHand.upsertDocument({
      organizationId,
      source: FAQ_SOURCE,
      externalId: "old-faq.md",
      content: "A document someone ingested by hand.",
    });
    await byHand.replaceChunks(handFaq, [
      {
        documentId: handFaq,
        organizationId,
        chunkIndex: 0,
        content: "A document someone ingested by hand.",
        tokenCount: 7,
        embedding: wordVector("A document someone ingested by hand."),
        embeddingModel: embedder.model,
      },
    ]);
    const otherSource = await byHand.upsertDocument({
      organizationId,
      source: "kb-product",
      externalId: "product.md",
      content: "Product knowledge of the same organization.",
    });
    const otherItem = upsertPayload();
    await send(otherOrganizationId, "index.upsert", otherItem);

    const { name, data } = await send(organizationId, "index.reconcile", { keep: [kept.item_id] });

    expect(name).toBe("index.reconcile");
    // The dropped item, the tombstone and the document put there by hand.
    expect(data).toMatchObject({ status: "done", result: { deleted: 3 } });
    expect(await documentOf(organizationId, dropped.item_id)).toBeNull();
    expect(await documentOf(organizationId, deletedItem)).toBeNull();
    expect(await documentOf(organizationId, "old-faq.md")).toBeNull();
    const orphans = await pool.query("SELECT 1 FROM rag_chunks WHERE document_id = $1", [handFaq]);
    expect(orphans.rowCount).toBe(0);
    expect(await search(organizationId, dropped.question)).not.toContain(dropped.item_id);

    // Another source and another organization are untouched.
    const product = await pool.query("SELECT 1 FROM rag_documents WHERE id = $1", [otherSource]);
    expect(product.rowCount).toBe(1);
    expect(await documentOf(otherOrganizationId, otherItem.item_id)).not.toBeNull();
    expect(await search(otherOrganizationId, otherItem.question)).toContain(otherItem.item_id);

    // The item that stays keeps its content and loses its revision...
    const stays = await documentOf(organizationId, kept.item_id);
    expect(stays?.content).toBe(itemContent(kept));
    expect(stays?.metadata).not.toHaveProperty("revision");
    expect(await search(organizationId, kept.question)).toContain(kept.item_id);

    // ...so an upsert with a lower revision applies after the reconcile.
    const restored: IndexUpsertPayload = {
      ...kept,
      revision: 2,
      answer: "The answer as it was in the backup.",
    };
    const after = await send(organizationId, "index.upsert", restored);
    expect(after.data).toMatchObject({
      status: "done",
      result: { reembedded: true, applied: true },
    });
    const document = await documentOf(organizationId, kept.item_id);
    expect(document?.content).toBe(itemContent(restored));
    expect(document?.metadata).toMatchObject({ revision: 2 });

    // An empty keep removes every faq document of the organization.
    const all = await send(organizationId, "index.reconcile", { keep: [] });
    expect(all.data).toMatchObject({ status: "done", result: { deleted: 1 } });
    const left = await pool.query("SELECT source FROM rag_documents WHERE organization_id = $1", [
      organizationId,
    ]);
    expect(left.rows).toEqual([{ source: "kb-product" }]);
  }, 90_000);

  it("a request with invalid data gets a failed result with invalid_payload", async () => {
    const organizationId = randomUUID();
    const { revision: _revision, ...withoutRevision } = upsertPayload();

    const { name, data } = await send(organizationId, "index.upsert", withoutRevision);

    expect(name).toBe("index.upsert");
    expect(data).toMatchObject({ status: "failed", error: { code: "invalid_payload" } });
    expect(data).not.toHaveProperty("result");
    expect(await documentOf(organizationId, withoutRevision.item_id)).toBeNull();
  }, 60_000);

  it("a write that fails half way leaves the copy as it was, and the same content is indexed on the next try", async () => {
    const organizationId = randomUUID();
    const item = upsertPayload({ revision: 1 });
    await indexer.upsert(organizationId, item);
    const before = await documentOf(organizationId, item.item_id);
    const chunksBefore = await chunksOf(before!.id);

    // An embedder whose vectors the table refuses: the document is written,
    // the chunk insert fails, and the transaction rolls both back.
    const broken: Embedder = {
      model: embedder.model,
      dim: 100,
      embed: async (texts) => texts.map((text) => wordVector(text, 100)),
    };
    const failing = new FaqKnowledgeIndexer({
      store: new PgFaqIndexStore(pool),
      chunker: new RecursiveChunker(),
      embedder: broken,
    });
    const next: IndexUpsertPayload = {
      ...item,
      revision: 2,
      answer: "Every day, including holidays, from eight to eight.",
    };

    const failure = await failing.upsert(organizationId, next).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(KnowledgeIndexError);
    expect((failure as KnowledgeIndexError).code).toBe("store_failed");
    // The old hash with the old chunks: never the new hash with old chunks.
    const untouched = await documentOf(organizationId, item.item_id);
    expect(untouched).toEqual(before);
    expect(await chunksOf(untouched!.id)).toEqual(chunksBefore);

    // The same content again, with the working embedder: the work is done.
    const calls = embedder.calls;
    expect(await indexer.upsert(organizationId, next)).toEqual({
      chunks: 1,
      reembedded: true,
      applied: true,
    });
    expect(embedder.calls).toBe(calls + 1);
    const after = await documentOf(organizationId, item.item_id);
    expect(after?.content_hash).toBe(sha256(itemContent(next)));
    expect((await chunksOf(after!.id))[0]?.content).toContain("including holidays");
  }, 60_000);

  it("writers of the same item do not interleave: the highest revision wins, whatever the order", async () => {
    const organizationId = randomUUID();
    const item = upsertPayload();
    const revisions = [1, 2, 3, 4, 5, 6];
    const versions = revisions.map((revision) => ({
      ...item,
      revision,
      answer: `The answer of revision number ${revision}.`,
    }));

    // All at once, newest first and oldest first mixed.
    const order = [
      versions[3]!,
      versions[5]!,
      versions[0]!,
      versions[4]!,
      versions[1]!,
      versions[2]!,
    ];
    const outcomes = await Promise.all(order.map((v) => indexer.upsert(organizationId, v)));

    // The newest always applies; an older one may or may not, by arrival.
    expect(outcomes[1]).toMatchObject({ applied: true });
    const document = await documentOf(organizationId, item.item_id);
    expect(document?.content).toBe(itemContent(versions[5]!));
    expect(document?.metadata).toMatchObject({ revision: 6 });
    const chunks = await chunksOf(document!.id);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain("revision number 6");
    const documents = await pool.query(
      "SELECT 1 FROM rag_documents WHERE organization_id = $1 AND source = $2",
      [organizationId, FAQ_SOURCE],
    );
    expect(documents.rowCount).toBe(1);
  }, 60_000);
});
