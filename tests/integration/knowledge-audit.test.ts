/**
 * The auditor of the knowledge base over a real search copy (contract
 * 1.6.0): the version the reader of the copy gives each item, `ai.audit`
 * from the batch queue to the results queue, and `ai.audit_chat` from the
 * requests queue to the results queue.
 *
 * Real Postgres with pgvector and real Redis (testcontainers), the real
 * workers, indexer, stores, chunker, retriever and tasks. Two things are of
 * the test. The embedder: 1536 dimensions derived from the words of the
 * text, so texts that share words are near each other. The model: a gateway
 * that answers by the items a call shows it, and records what it was sent.
 * No provider is called.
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

import {
  startKnowledgeBatchWorker,
  startKnowledgeWorker,
} from "../../src/integration/knowledge-queue.js";
import type {
  LLMGateway,
  LLMRequestOptions,
  LLMResponse,
} from "../../src/integration/llm-gateway.js";
import { FAQ_SOURCE, PgFaqIndexStore } from "../../src/knowledge/faq-index-store.js";
import { FaqKnowledgeIndexer, itemContent } from "../../src/knowledge/indexer.js";
import {
  aiAuditChatResultSchema,
  aiAuditResultSchema,
  knowledgeResultSchema,
  type AiAuditChatResult,
  type AiAuditInReviewItem,
  type AiAuditResult,
  type IndexUpsertPayload,
  type KnowledgeResult,
} from "../../src/knowledge/messages.js";
import {
  AUDIT_CHAT_SYSTEM_PROMPT,
  AUDIT_SYSTEM_PROMPT,
} from "../../src/knowledge/tasks/prompts.js";
import { createKnowledgeTasks } from "../../src/knowledge/tasks/tasks.js";
import { RecursiveChunker } from "../../src/rag/chunker.js";
import { RagRetriever } from "../../src/rag/retriever.js";
import type { Embedder } from "../../src/rag/types.js";
import { PgVectorStore } from "../../src/rag/vector-store.js";
import { setupInfra } from "../helpers/integration-setup.js";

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
  /** The texts of every call, in order: one list per call. */
  batches: string[][] = [];

  async embed(texts: string[]): Promise<number[][]> {
    this.batches.push([...texts]);
    return texts.map((text) => wordVector(text));
  }
}

const AUDIT_PURPOSE = "knowledge:audit";
const AUDIT_CHAT_PURPOSE = "knowledge:audit:chat";

/** The ids of the items a call shows the model, in the order of the message. */
function shownIn(call: LLMRequestOptions): string[] {
  const user = call.messages[1]?.content ?? "";
  return [...user.matchAll(/<item_text id="([^"]*)">/g)].map((match) => match[1] ?? "");
}

/**
 * The model of the auditor: it answers by the items a call shows it. For a
 * report, with the findings the test gave for them, and with none otherwise.
 * For a conversation, with the answer the test gave for them, and with one
 * that is about no item otherwise.
 */
class AuditModel implements LLMGateway {
  calls: LLMRequestOptions[] = [];
  /** What the model finds in a group, by the ids of the items it is shown. */
  findings: (shown: string[]) => unknown[] = () => [];
  /** What the model answers to a message, by the ids of the items it is shown. */
  answers: (shown: string[]) => unknown = () => ({
    answer: "The knowledge base has nothing about that.",
    cited_item_ids: [],
    proposal: null,
  });

  async complete(options: LLMRequestOptions): Promise<LLMResponse> {
    this.calls.push(options);
    const purpose = options.meta?.purpose;
    if (purpose !== AUDIT_PURPOSE && purpose !== AUDIT_CHAT_PURPOSE) {
      throw new Error("the model of the test was called for something else");
    }
    const shown = shownIn(options);
    return {
      content: JSON.stringify(
        purpose === AUDIT_PURPOSE ? { findings: this.findings(shown) } : this.answers(shown),
      ),
      tool_calls: [],
      usage: { input_tokens: 1200, output_tokens: 85, total_tokens: 1285 },
      model: "gpt-4o-mini",
      provider: "openai",
      latency_ms: 1,
    };
  }
}

/** What one call of the model of the test used: 1200 and 85 tokens of gpt-4o-mini cost 231 micros. */
const ONE_CALL_USAGE = {
  input_tokens: 1200,
  output_tokens: 85,
  cost_usd_micros: 231,
  model: "gpt-4o-mini",
};

describe.skipIf(!RUN)("the auditor of the knowledge base (integration)", () => {
  const REQUESTS_QUEUE = "test.knowledge.audit.requests";
  const BATCH_QUEUE = "test.knowledge.audit.batch";
  const RESULTS_QUEUE = "test.knowledge.audit.results";

  let pool: Pool;
  let teardown: () => Promise<void>;
  let requests: Queue;
  let batch: Queue;
  let resultsQueue: Queue<KnowledgeResult>;
  let store: PgFaqIndexStore;
  let vectorStore: PgVectorStore;
  let indexer: FaqKnowledgeIndexer;
  let embedder: WordEmbedder;
  let chunker: RecursiveChunker;
  let model: AuditModel;

  /** Results by request id, and who is waiting for one. */
  const arrived = new Map<string, { name: string; data: KnowledgeResult }>();
  const waiting = new Map<string, (result: { name: string; data: KnowledgeResult }) => void>();

  beforeAll(async () => {
    const infra = await setupInfra({
      migrationsDir: join(__dirname, "..", "..", "migrations"),
    });
    pool = new Pool({ connectionString: infra.databaseUrl });
    const connection = { url: infra.redisUrl };

    embedder = new WordEmbedder();
    chunker = new RecursiveChunker();
    store = new PgFaqIndexStore(pool);
    vectorStore = new PgVectorStore(pool);
    indexer = new FaqKnowledgeIndexer({ store, chunker, embedder });
    model = new AuditModel();

    requests = new Queue(REQUESTS_QUEUE, { connection });
    batch = new Queue(BATCH_QUEUE, { connection });
    resultsQueue = new Queue<KnowledgeResult>(RESULTS_QUEUE, { connection });

    // The backend's side of the results queue.
    const resultsConsumer = new Worker<KnowledgeResult>(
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

    // The tasks as the process makes them: a report calls the gateway of the
    // tasks, reads the items with their store and searches the copy with the
    // embedder and the vector store of the search; a conversation calls the
    // same gateway, reads the items with the same store and finds the ones
    // most like a message with the retriever of the search. No evaluation
    // round runs in this file.
    const tasks = createKnowledgeTasks({
      gateway: model,
      retriever: new RagRetriever(embedder, vectorStore),
      store,
      minScore: 0.5,
      evaluation: {
        embedder,
        vectorStore,
        chunker,
        gatewayFor: () => model,
        judgeModel: "openai/gpt-4o",
        defaultModel: "openai/gpt-4o-mini",
        defaults: { topK: 5, minScore: 0.5 },
        parallelism: 2,
      },
      audit: {
        embedder,
        vectorStore,
        chunker,
        minSimilarity: 0.5,
        maxGroups: 200,
        parallelism: 2,
      },
    });
    const shared = { connection, indexer, tasks, results: resultsQueue };
    const knowledgeWorker = startKnowledgeWorker({
      ...shared,
      requestsQueueName: REQUESTS_QUEUE,
      logger: pino({ level: "silent" }),
      concurrency: 2,
    });
    const knowledgeBatchWorker = startKnowledgeBatchWorker({
      ...shared,
      batchQueueName: BATCH_QUEUE,
      logger: pino({ level: "silent" }),
      concurrency: 1,
    });

    teardown = async () => {
      await knowledgeWorker.close();
      await knowledgeBatchWorker.close();
      await resultsConsumer.close();
      await requests.close();
      await batch.close();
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

  /** Puts an `ai.audit` on the batch queue, as the backend does, and waits for its done result. */
  async function audit(
    organizationId: string,
    payload: unknown,
  ): Promise<{ result: AiAuditResult; data: KnowledgeResult }> {
    const requestId = randomUUID();
    await batch.add(
      "ai.audit",
      { request_id: requestId, organization_id: organizationId, kind: "ai.audit", payload },
      { attempts: 1, removeOnComplete: true, removeOnFail: { age: 3600 } },
    );
    const { name, data } = await resultOf(requestId);
    expect(knowledgeResultSchema.safeParse(data).success).toBe(true);
    expect(name).toBe("ai.audit");
    expect(data.request_id).toBe(requestId);
    expect(data.organization_id).toBe(organizationId);
    expect(data.kind).toBe("ai.audit");
    expect(data.status).toBe("done");
    return { result: aiAuditResultSchema.parse((data as { result: unknown }).result), data };
  }

  /** Puts an `ai.audit_chat` on the requests queue, as the backend does, and waits for its done result. */
  async function chat(
    organizationId: string,
    payload: unknown,
  ): Promise<{ result: AiAuditChatResult; data: KnowledgeResult }> {
    const requestId = randomUUID();
    await requests.add(
      "ai.audit_chat",
      { request_id: requestId, organization_id: organizationId, kind: "ai.audit_chat", payload },
      { attempts: 1, removeOnComplete: true, removeOnFail: { age: 3600 } },
    );
    const { name, data } = await resultOf(requestId);
    expect(knowledgeResultSchema.safeParse(data).success).toBe(true);
    expect(name).toBe("ai.audit_chat");
    expect(data.request_id).toBe(requestId);
    expect(data.organization_id).toBe(organizationId);
    expect(data.kind).toBe("ai.audit_chat");
    expect(data.status).toBe("done");
    return { result: aiAuditChatResultSchema.parse((data as { result: unknown }).result), data };
  }

  // Invented content: no organization, service or person is real.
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

  // Most of its words are the ones of the item about the hours.
  const weekdaysItem = (): IndexUpsertPayload =>
    upsertPayload({
      question: "What are the opening hours of the clinic on weekdays?",
      answer: "The clinic opens Monday to Friday, from nine to six.",
      keywords: ["hours"],
    });

  // Like the item about the hours too, less so.
  const holidaysItem = (): IndexUpsertPayload =>
    upsertPayload({
      question: "What are the opening hours of the clinic on holidays?",
      answer: "On holidays the clinic opens from nine to one.",
      keywords: ["holidays"],
    });

  // Nearly no word of it is in the items about the hours.
  const parkingItem = (): IndexUpsertPayload =>
    upsertPayload({
      question: "Where can I park the car?",
      answer: "There is a garage next door.",
      keywords: ["parking"],
    });

  /** An item that was never published, like the items about the hours: it travels with its text. */
  const saturdaysInReview = (): AiAuditInReviewItem => ({
    item_id: randomUUID(),
    version_id: randomUUID(),
    question: "What are the opening hours of the clinic on Saturdays?",
    answer: "Monday to Friday, from nine to six, and on Saturdays from nine to one.",
    keywords: ["hours"],
    category: null,
    sensitive: false,
  });

  /** A published item as a request names it: at the version the copy holds. */
  const named = (item: IndexUpsertPayload): { item_id: string; version_id: string } => ({
    item_id: item.item_id,
    version_id: item.version_id,
  });

  /** Writes the items into the copy of the organization, as the index worker does. */
  async function publish(organizationId: string, ...items: IndexUpsertPayload[]): Promise<void> {
    for (const item of items) {
      expect(await indexer.upsert(organizationId, item)).toMatchObject({ applied: true });
    }
  }

  /** Every row of the copy of an organization, as text: the same text means nothing was written. */
  async function snapshot(organizationId: string): Promise<string> {
    const documents = await pool.query(
      `SELECT id, source, external_id, title, content, content_hash, metadata, updated_at
         FROM rag_documents WHERE organization_id = $1 ORDER BY id`,
      [organizationId],
    );
    const chunks = await pool.query(
      `SELECT id, document_id, chunk_index, content, metadata, embedding::text AS embedding
         FROM rag_chunks WHERE organization_id = $1 ORDER BY id`,
      [organizationId],
    );
    return JSON.stringify({ documents: documents.rows, chunks: chunks.rows });
  }

  it("the reader of the copy says at which version it holds an item", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    // A long answer, within the limit of one: several chunks, all of one version.
    const long = upsertPayload({
      question: "What is in the list of the clinic?",
      answer: Array.from({ length: 520 }, (_, n) => `w${n}`).join(" "),
      keywords: [],
    });
    await publish(organizationId, hours);
    expect((await indexer.upsert(organizationId, long)).chunks).toBeGreaterThan(1);

    const read = await store.readItems(organizationId, [hours.item_id, long.item_id]);
    expect(read.find((item) => item.itemId === hours.item_id)).toEqual({
      itemId: hours.item_id,
      question: hours.question,
      content: itemContent(hours),
      sensitive: false,
      versionId: hours.version_id,
    });
    expect(read.find((item) => item.itemId === long.item_id)?.versionId).toBe(long.version_id);

    // The same text published as another version: nothing is embedded again,
    // and the copy holds the new version.
    const next = { ...hours, version_id: randomUUID(), revision: 2 };
    expect(await indexer.upsert(organizationId, next)).toMatchObject({
      applied: true,
      reembedded: false,
    });
    const [again] = await store.readItems(organizationId, [hours.item_id]);
    expect(again?.versionId).toBe(next.version_id);

    // A document put in the copy by hand, under the source of the FAQ: its
    // chunks carry no version.
    const byHand = randomUUID();
    const text = "A page of the handbook of the clinic, about the opening hours.";
    const documentId = await vectorStore.upsertDocument({
      organizationId,
      source: FAQ_SOURCE,
      externalId: byHand,
      title: "A page of the handbook",
      content: text,
      metadata: {},
    });
    await vectorStore.replaceChunks(documentId, [
      {
        documentId,
        organizationId,
        chunkIndex: 0,
        content: text,
        tokenCount: 12,
        embedding: wordVector(text),
        embeddingModel: "test-word-embedder",
        metadata: {},
      },
    ]);
    const [manual] = await store.readItems(organizationId, [byHand]);
    expect(manual).toMatchObject({ itemId: byHand, content: text, versionId: null });
  }, 60_000);

  it("ai.audit, from the batch queue to the results queue: the items that are alike fall in one group, with the item in review, and the model is shown exactly them", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const weekdays = weekdaysItem();
    const park = parkingItem();
    // In the copy, like the item about the hours, and not named by the request.
    const holidays = holidaysItem();
    await publish(organizationId, hours, weekdays, park, holidays);
    // Another organization published an item under the very id of the hours.
    await publish(otherOrganizationId, {
      ...hours,
      answer: "Monday to Friday, from nine to six. Written by another organization.",
    });
    const saturdays = saturdaysInReview();
    const before = await snapshot(organizationId);
    const callsBefore = model.calls.length;
    embedder.batches = [];
    const finding = {
      type: "contradiction",
      severity: "high",
      explanation: "One item says Monday to Friday, the other adds Saturdays.",
      fix: {
        kind: "rewrite",
        item_id: hours.item_id,
        question: "What are the opening hours of the clinic?",
        answer: "Monday to Friday, from nine to six, and on Saturdays from nine to one.",
      },
    };
    model.findings = (shown) =>
      shown.includes(hours.item_id)
        ? [{ ...finding, item_ids: [hours.item_id, saturdays.item_id] }]
        : [];

    const { result, data } = await audit(organizationId, {
      locale: "en",
      published: [named(hours), named(weekdays), named(park)],
      in_review: [saturdays],
    });

    expect(result).toEqual({
      // The three published items the request names, and the one in review.
      audited: 4,
      skipped: 0,
      groups: 1,
      groups_left_out: 0,
      findings: [
        {
          type: "contradiction",
          severity: "high",
          // Each item at the version that was read.
          items: [named(hours), { item_id: saturdays.item_id, version_id: saturdays.version_id }],
          explanation: finding.explanation,
          fix: finding.fix,
        },
      ],
      findings_left_out: 0,
    });
    // One group, so one call.
    expect(data.usage).toEqual(ONE_CALL_USAGE);

    const calls = model.calls.slice(callsBefore);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.meta).toEqual({ organizationId, purpose: AUDIT_PURPOSE });
    expect(call.messages[0]).toEqual({ role: "system", content: AUDIT_SYSTEM_PROMPT });
    // The model is shown the three items that are alike, and no other: not
    // the item about the parking, which is like none of them.
    expect([...shownIn(call)].sort()).toEqual(
      [hours.item_id, weekdays.item_id, saturdays.item_id].sort(),
    );
    const user = call.messages[1]!.content;
    // The published ones with the text of the copy, the one in review with
    // the text the index would hold for it, and marked as not published.
    expect(user).toContain(itemContent(hours));
    expect(user).toContain(itemContent(weekdays));
    expect(user).toContain(itemContent(saturdays));
    expect(user).toContain(`<item_status id="${hours.item_id}">\npublished\n</item_status>`);
    expect(user).toContain(`<item_status id="${saturdays.item_id}">\nin_review\n</item_status>`);
    expect(user).not.toContain(park.answer);
    // A document of the copy that the request does not name is not shown,
    // however like the others it is, and neither is the text another
    // organization holds under the id of an item of the request.
    expect(user).not.toContain(holidays.item_id);
    expect(user).not.toContain(holidays.answer);
    expect(user).not.toContain("Written by another organization.");

    // The texts were embedded in one batch, not one call per item: the
    // published ones in the order of the request, then the one in review.
    expect(embedder.batches).toEqual([
      [itemContent(hours), itemContent(weekdays), itemContent(park), itemContent(saturdays)],
    ]);
    // A report reads the copy and never writes it.
    expect(await snapshot(organizationId)).toBe(before);
  }, 60_000);

  it("ai.audit: a published item requested at another version than the copy holds is skipped, and so is one the copy does not hold", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    const weekdays = weekdaysItem();
    await publish(organizationId, hours, weekdays);
    const saturdays = saturdaysInReview();
    const before = await snapshot(organizationId);
    const callsBefore = model.calls.length;
    model.findings = () => [];

    const { result, data } = await audit(organizationId, {
      locale: "en",
      published: [
        named(hours),
        // The backend published another version, which the copy does not hold yet.
        { item_id: weekdays.item_id, version_id: randomUUID() },
        // The copy never saw this one.
        { item_id: randomUUID(), version_id: randomUUID() },
      ],
      in_review: [saturdays],
    });

    expect(result).toEqual({
      // The item about the hours and the one in review.
      audited: 2,
      skipped: 2,
      groups: 1,
      groups_left_out: 0,
      findings: [],
      findings_left_out: 0,
    });
    expect(data.usage).toEqual(ONE_CALL_USAGE);

    // The text the copy holds for the skipped item is not the one the
    // backend named: the model is not shown it, though it is like the others.
    const calls = model.calls.slice(callsBefore);
    expect(calls).toHaveLength(1);
    expect([...shownIn(calls[0]!)].sort()).toEqual([hours.item_id, saturdays.item_id].sort());
    expect(calls[0]!.messages[1]!.content).not.toContain(weekdays.item_id);
    expect(calls[0]!.messages[1]!.content).not.toContain(weekdays.answer);
    expect(await snapshot(organizationId)).toBe(before);
  }, 60_000);

  it("ai.audit: with nothing alike no model is called, and the result has its counts and no usage", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    const park = parkingItem();
    await publish(organizationId, hours, park);
    const callsBefore = model.calls.length;

    const { result, data } = await audit(organizationId, {
      locale: "en",
      published: [named(hours), named(park)],
      in_review: [],
    });

    expect(result).toEqual({
      audited: 2,
      skipped: 0,
      groups: 0,
      groups_left_out: 0,
      findings: [],
      findings_left_out: 0,
    });
    expect(data).not.toHaveProperty("usage");
    expect(model.calls).toHaveLength(callsBefore);
  }, 60_000);

  it("ai.audit_chat, from the requests queue to the results queue: the named item and the items most like the message are shown, and the proposal comes back with the versions the copy holds", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const weekdays = weekdaysItem();
    const holidays = holidaysItem();
    // Like the message in nearly nothing: the person names it.
    const park = parkingItem();
    await publish(organizationId, hours, weekdays, holidays, park);
    // The item about the hours is published again, as another version: the
    // copy holds that one now.
    const republished = { ...hours, version_id: randomUUID(), revision: 2 };
    await publish(organizationId, republished);
    // Another organization published an item under the very id of the one
    // the person names, and an item of its own that is like the message.
    const foreign = upsertPayload({
      answer: "Every day, around the clock. Written by another organization.",
    });
    await publish(
      otherOrganizationId,
      { ...park, answer: "There is no garage. Written by another organization." },
      foreign,
    );
    const before = await snapshot(organizationId);
    const callsBefore = model.calls.length;
    const proposal = {
      type: "overlap",
      severity: "low",
      explanation: "The two items give the same opening hours.",
      fix: {
        kind: "merge",
        keep_item_id: hours.item_id,
        archive_item_ids: [weekdays.item_id],
        question: "What are the opening hours of the clinic?",
        answer: "The clinic opens Monday to Friday, from nine to six.",
      },
    };
    model.answers = () => ({
      answer: "Two items give the opening hours, and they say the same.",
      // An item it was shown, an item of another organization, and the named one.
      cited_item_ids: [hours.item_id, foreign.item_id, park.item_id],
      proposal: { ...proposal, item_ids: [hours.item_id, weekdays.item_id] },
    });

    const { result, data } = await chat(organizationId, {
      locale: "en",
      message: "What are the opening hours of the clinic?",
      history: [
        { role: "user", text: "Is there anything about the parking?" },
        { role: "assistant", text: "One item says there is a garage next door." },
      ],
      item_ids: [park.item_id],
    });

    expect(result).toEqual({
      answer: "Two items give the opening hours, and they say the same.",
      // The item of the other organization was not shown: it cannot be cited.
      cited_item_ids: [hours.item_id, park.item_id],
      proposal: {
        type: "overlap",
        severity: "low",
        // Each item at the version the copy holds: the one published last.
        items: [{ item_id: hours.item_id, version_id: republished.version_id }, named(weekdays)],
        explanation: proposal.explanation,
        fix: proposal.fix,
      },
    });
    // One message, so one call.
    expect(data.usage).toEqual(ONE_CALL_USAGE);

    const calls = model.calls.slice(callsBefore);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.meta).toEqual({ organizationId, purpose: AUDIT_CHAT_PURPOSE });
    expect(call.messages[0]).toEqual({ role: "system", content: AUDIT_CHAT_SYSTEM_PROMPT });
    // The named item first, then the items most like the message: every
    // item of the organization here, and none of the other organization.
    const shown = shownIn(call);
    expect(shown[0]).toBe(park.item_id);
    expect([...shown].sort()).toEqual(
      [park.item_id, hours.item_id, weekdays.item_id, holidays.item_id].sort(),
    );
    const user = call.messages[1]!.content;
    // Each with the text of the copy and its mark, and with no status.
    for (const item of [park, hours, weekdays, holidays]) {
      expect(user).toContain(itemContent(item));
      expect(user).toContain(`<item_sensitive id="${item.item_id}">\nno\n</item_sensitive>`);
    }
    expect(user).not.toContain("<item_status");
    // The earlier messages and the new one, each in its own block.
    expect(user).toContain(
      "<earlier_message>\nIs there anything about the parking?\n</earlier_message>",
    );
    expect(user).toContain(
      "<earlier_answer>\nOne item says there is a garage next door.\n</earlier_answer>",
    );
    expect(user).toContain("<message>\nWhat are the opening hours of the clinic?\n</message>");
    // Neither the text another organization holds under the id of the named
    // item, nor its own item, however like the message it is.
    expect(user).not.toContain("Written by another organization.");
    expect(user).not.toContain(foreign.item_id);
    // A conversation reads the copy and never writes it.
    expect(await snapshot(organizationId)).toBe(before);
  }, 60_000);

  it("ai.audit_chat: a named item the copy does not hold is left out, and an item whose version the copy does not know is shown and cited but is in no proposal", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    await publish(organizationId, hours);
    // A document put in the copy by hand, under the source of the FAQ: its
    // chunks carry no version.
    const byHand = randomUUID();
    const text = "A page of the handbook of the clinic, about the opening hours.";
    const documentId = await vectorStore.upsertDocument({
      organizationId,
      source: FAQ_SOURCE,
      externalId: byHand,
      title: "A page of the handbook",
      content: text,
      metadata: {},
    });
    await vectorStore.replaceChunks(documentId, [
      {
        documentId,
        organizationId,
        chunkIndex: 0,
        content: text,
        tokenCount: 12,
        embedding: wordVector(text),
        embeddingModel: "test-word-embedder",
        metadata: {},
      },
    ]);
    // The copy never saw this one.
    const unknown = randomUUID();
    const before = await snapshot(organizationId);
    const callsBefore = model.calls.length;
    model.answers = () => ({
      answer: "The handbook and one item talk about the opening hours.",
      cited_item_ids: [byHand, unknown, hours.item_id],
      proposal: {
        type: "overlap",
        severity: "low",
        item_ids: [hours.item_id, byHand],
        explanation: "The page and the item give the same opening hours.",
        fix: null,
      },
    });

    const { result, data } = await chat(organizationId, {
      locale: "en",
      message: "What are the opening hours of the clinic?",
      history: [],
      item_ids: [unknown, byHand],
    });

    expect(result).toEqual({
      answer: "The handbook and one item talk about the opening hours.",
      cited_item_ids: [byHand, hours.item_id],
      // The proposal names an item with no version: it is dropped, and the answer stays.
      proposal: null,
    });
    expect(data.usage).toEqual(ONE_CALL_USAGE);

    const calls = model.calls.slice(callsBefore);
    expect(calls).toHaveLength(1);
    // The named document, then the published item the search found.
    expect(shownIn(calls[0]!)).toEqual([byHand, hours.item_id]);
    expect(calls[0]!.messages[1]!.content).toContain(text);
    expect(calls[0]!.messages[1]!.content).not.toContain(unknown);
    expect(await snapshot(organizationId)).toBe(before);
  }, 60_000);
});
