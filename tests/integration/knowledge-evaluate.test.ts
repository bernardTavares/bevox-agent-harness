/**
 * The evaluation round over a real search copy (contract 1.5.0): the
 * exclusion in the query of the vector store, the search of a round with
 * pending changes laid over the copy, and one `ai.evaluate` of each mode
 * from the batch queue to the results queue.
 *
 * Real Postgres with pgvector and real Redis (testcontainers), the real
 * worker, indexer, stores, chunker and tasks. Two things are of the test.
 * The embedder: 1536 dimensions derived from the words of the text, so texts
 * that share words are near each other. The models: a gateway that answers
 * by what a call is for and what it is about, and records what it was sent.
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
  aiEvaluateResultSchema,
  knowledgeResultSchema,
  type AiEvaluateChange,
  type IndexUpsertPayload,
  type KnowledgeResult,
} from "../../src/knowledge/messages.js";
import { OverlaySearch } from "../../src/knowledge/tasks/overlay-search.js";
import { EVALUATE_JUDGE_SYSTEM_PROMPT } from "../../src/knowledge/tasks/prompts.js";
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
  /** Every text embedded, in order. */
  embedded: string[] = [];

  async embed(texts: string[]): Promise<number[][]> {
    this.embedded.push(...texts);
    return texts.map((text) => wordVector(text));
  }
}

const ANSWER_PURPOSE = "knowledge:evaluate:answer";
const JUDGE_PURPOSE = "knowledge:evaluate:judge";

/**
 * The models of a round: answers by what a call is for. The agent answers a
 * question with the answer the test gave for it; the judge passes an answer
 * unless the test said otherwise. Each response names the model of its kind.
 */
class RoundModels implements LLMGateway {
  calls: LLMRequestOptions[] = [];
  /** What the agent answers, by the text of the question. */
  answers = new Map<string, string>();
  /** The answers the judge does not pass. */
  failing = new Set<string>();

  async complete(options: LLMRequestOptions): Promise<LLMResponse> {
    this.calls.push(options);
    const user = options.messages[1]?.content ?? "";
    const purpose = options.meta?.purpose;
    if (purpose === ANSWER_PURPOSE) {
      const answer = this.answers.get(user);
      if (answer === undefined) throw new Error("the test gave no answer for this question");
      return this.response(answer, "gpt-4o-mini");
    }
    if (purpose === JUDGE_PURPOSE) {
      const answer = /<answer>\n([\s\S]*?)\n<\/answer>/.exec(user)?.[1] ?? "";
      const passed = !this.failing.has(answer);
      const reason = passed ? "The answer gives the same facts." : "The answer gives another fact.";
      return this.response(JSON.stringify({ passed, reason }), "gpt-4o");
    }
    throw new Error("the models of the test were called for something else");
  }

  of(purpose: string): LLMRequestOptions[] {
    return this.calls.filter((call) => call.meta?.purpose === purpose);
  }

  private response(content: string, model: string): LLMResponse {
    return {
      content,
      tool_calls: [],
      usage: { input_tokens: 1200, output_tokens: 85, total_tokens: 1285 },
      model,
      provider: "openai",
      latency_ms: 1,
    };
  }
}

describe.skipIf(!RUN)("knowledge evaluation round (integration)", () => {
  const REQUESTS_QUEUE = "test.knowledge.evaluate.requests";
  const BATCH_QUEUE = "test.knowledge.evaluate.batch";
  const RESULTS_QUEUE = "test.knowledge.evaluate.results";

  let pool: Pool;
  let teardown: () => Promise<void>;
  let batch: Queue;
  let resultsQueue: Queue<KnowledgeResult>;
  let store: PgFaqIndexStore;
  let vectorStore: PgVectorStore;
  let indexer: FaqKnowledgeIndexer;
  let embedder: WordEmbedder;
  let chunker: RecursiveChunker;
  let models: RoundModels;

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
    models = new RoundModels();

    const requests = new Queue(REQUESTS_QUEUE, { connection });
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

    // The tasks as the process makes them. The gateway of the short tasks is
    // never called here; a round asks for its own, by model. No audit report
    // runs in this file (see knowledge-audit.test.ts).
    const tasks = createKnowledgeTasks({
      gateway: models,
      retriever: new RagRetriever(embedder, vectorStore),
      store,
      minScore: 0.5,
      evaluation: {
        embedder,
        vectorStore,
        chunker,
        gatewayFor: () => models,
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

  /** Puts an `ai.evaluate` on the batch queue, as the backend does, and waits for its result. */
  async function evaluate(
    organizationId: string,
    payload: unknown,
  ): Promise<{ name: string; data: KnowledgeResult }> {
    const requestId = randomUUID();
    await batch.add(
      "ai.evaluate",
      { request_id: requestId, organization_id: organizationId, kind: "ai.evaluate", payload },
      { attempts: 1, removeOnComplete: true, removeOnFail: { age: 3600 } },
    );
    const result = await resultOf(requestId);
    expect(knowledgeResultSchema.safeParse(result.data).success).toBe(true);
    expect(result.data.request_id).toBe(requestId);
    expect(result.data.organization_id).toBe(organizationId);
    expect(result.data.kind).toBe("ai.evaluate");
    return result;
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

  const holidaysItem = (): IndexUpsertPayload =>
    upsertPayload({
      question: "What are the opening hours on holidays?",
      answer: "On holidays the clinic opens from nine to one.",
      keywords: ["holidays"],
    });

  const parkingItem = (): IndexUpsertPayload =>
    upsertPayload({
      question: "Where can I park the car?",
      answer: "There is a garage next door.",
      keywords: ["parking"],
    });

  // No word of it is in the question about the hours: only its own question finds it.
  const medicationItem = (): IndexUpsertPayload =>
    upsertPayload({
      question: "Can I take my medication before an exam?",
      answer: "A person answers medication questions.",
      keywords: ["medication"],
      sensitive: true,
    });

  /** Writes the items into the copy of the organization, as the index worker does. */
  async function publish(organizationId: string, ...items: IndexUpsertPayload[]): Promise<void> {
    for (const item of items) {
      expect(await indexer.upsert(organizationId, item)).toMatchObject({ applied: true });
    }
  }

  /** The pending change of an item: its content with another answer, and no revision. */
  function changeOf(item: IndexUpsertPayload, over: Partial<AiEvaluateChange>): AiEvaluateChange {
    return {
      item_id: item.item_id,
      version_id: randomUUID(),
      question: item.question,
      answer: item.answer,
      keywords: item.keywords,
      category: item.category,
      sensitive: item.sensitive,
      ...over,
    };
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

  /** The items of the chunks a search returned, in order. */
  const itemsOf = (chunks: Array<{ metadata: Record<string, unknown> }>): unknown[] =>
    chunks.map((chunk) => chunk.metadata["item_id"]);

  it("the vector search leaves documents out in its query: the rows returned are the best of what is left", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const holidays = holidaysItem();
    const park = parkingItem();
    await publish(organizationId, hours, holidays, park);
    // Another organization published an item under the very same id.
    await publish(otherOrganizationId, { ...hours, answer: "Every day, all day." });
    const query = {
      queryEmbedding: wordVector(hours.question),
      organizationId,
      source: FAQ_SOURCE,
      topK: 2,
    };

    // As it is: the two nearest of the three.
    expect(itemsOf(await vectorStore.similaritySearch(query))).toEqual([
      hours.item_id,
      holidays.item_id,
    ]);

    // Without the nearest one the third item comes in: two rows still, not
    // the two of before with one taken away.
    const without = await vectorStore.similaritySearch({
      ...query,
      exclude: { source: FAQ_SOURCE, externalIds: [hours.item_id] },
    });
    expect(itemsOf(without)).toEqual([holidays.item_id, park.item_id]);

    // The same UUID in other letters is the same item.
    expect(
      itemsOf(
        await vectorStore.similaritySearch({
          ...query,
          exclude: { source: FAQ_SOURCE, externalIds: [hours.item_id.toUpperCase()] },
        }),
      ),
    ).toEqual([holidays.item_id, park.item_id]);

    // Several at once, and one that is in no copy.
    expect(
      itemsOf(
        await vectorStore.similaritySearch({
          ...query,
          exclude: { source: FAQ_SOURCE, externalIds: [hours.item_id, randomUUID(), park.item_id] },
        }),
      ),
    ).toEqual([holidays.item_id]);

    // An empty list, and an exclusion of another source, leave nothing out.
    for (const exclude of [
      { source: FAQ_SOURCE, externalIds: [] },
      { source: "manual", externalIds: [hours.item_id] },
    ]) {
      expect(itemsOf(await vectorStore.similaritySearch({ ...query, exclude }))).toEqual([
        hours.item_id,
        holidays.item_id,
      ]);
    }

    // The other organization still finds its own item of that id.
    expect(
      itemsOf(
        await vectorStore.similaritySearch({
          ...query,
          organizationId: otherOrganizationId,
          exclude: { source: "manual", externalIds: [hours.item_id] },
        }),
      ),
    ).toEqual([hours.item_id]);
  }, 60_000);

  it("the exclusion is of one source: a document of another source, or with no external id, stays", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    await publish(organizationId, hours);
    // A page of a handbook under the id of the item, and a document with no external id.
    const text = "What are the opening hours of the clinic? See the handbook.";
    for (const [source, externalId] of [
      ["manual", hours.item_id],
      [FAQ_SOURCE, undefined],
    ] as const) {
      const documentId = await vectorStore.upsertDocument({
        organizationId,
        source,
        ...(externalId === undefined ? {} : { externalId }),
        title: `A document of the source ${source}`,
        content: text,
        metadata: { origin: source },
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
          metadata: { origin: source },
        },
      ]);
    }

    const found = await vectorStore.similaritySearch({
      queryEmbedding: wordVector(hours.question),
      organizationId,
      topK: 10,
      exclude: { source: FAQ_SOURCE, externalIds: [hours.item_id] },
    });

    // Only the item itself is gone.
    expect(found.map((chunk) => chunk.metadata["origin"]).sort()).toEqual([FAQ_SOURCE, "manual"]);
    expect(itemsOf(found)).toEqual([undefined, undefined]);
  }, 60_000);

  it("the search of a round lays a pending change over the copy, with the score the store would give, and writes nothing", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    const park = parkingItem();
    await publish(organizationId, hours, park);
    const pending = changeOf(park, { answer: "Park on a street behind our building." });
    const before = await snapshot(organizationId);
    embedder.embedded = [];

    const search = await OverlaySearch.prepare(
      { embedder, store: vectorStore, chunker },
      { organizationId, changes: [pending], defaultTopK: 5 },
    );
    // The text of the change was embedded once, as the index worker would index it.
    expect(embedder.embedded).toEqual([itemContent(pending)]);

    // A question the change touches: the hit is the pending text now.
    const touched = search.probe();
    const hits = await touched.retrieve({
      query: park.question,
      organizationId,
      source: FAQ_SOURCE,
      topK: 5,
      minScore: 0.5,
    });
    expect(touched.found?.changed).toBe(true);
    expect(touched.found?.overlay.identities).toEqual([`change:${park.item_id}:0`]);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      content: itemContent(pending),
      source: FAQ_SOURCE,
      title: pending.question,
      metadata: {
        item_id: park.item_id,
        version_id: pending.version_id,
        sensitive: false,
        category: "General",
      },
    });

    // A question it does not touch: the same stored chunk, before and after.
    const untouched = search.probe();
    await untouched.retrieve({
      query: hours.question,
      organizationId,
      source: FAQ_SOURCE,
      topK: 5,
      minScore: 0.5,
    });
    expect(untouched.found?.changed).toBe(false);
    expect(itemsOf(untouched.found?.overlay.hits ?? [])).toEqual([hours.item_id]);
    expect(untouched.found?.overlay.bestScore).toBeGreaterThan(0.5);

    // Each query was embedded once.
    expect(embedder.embedded).toEqual([itemContent(pending), park.question, hours.question]);
    // Nothing was written: the copy is the one of before, row by row.
    expect(await snapshot(organizationId)).toBe(before);

    // The same change, published for real in another organization: the store
    // scores it as the round did in memory.
    const elsewhere = randomUUID();
    await publish(elsewhere, {
      ...park,
      revision: 1,
      version_id: pending.version_id,
      answer: pending.answer,
    });
    const [stored] = await vectorStore.similaritySearch({
      queryEmbedding: wordVector(park.question),
      organizationId: elsewhere,
      source: FAQ_SOURCE,
      topK: 1,
    });
    expect(stored?.content).toBe(itemContent(pending));
    expect(hits[0]!.score).toBeCloseTo(stored!.score, 5);
    expect(touched.found?.overlay.bestScore).toBeCloseTo(stored!.score, 5);
  }, 60_000);

  it("ai.evaluate of a full round, from the batch queue to the results queue", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const park = parkingItem();
    const medication = medicationItem();
    await publish(organizationId, hours, park, medication);
    // Another organization answers the question about gift cards; this one does not.
    await publish(
      otherOrganizationId,
      upsertPayload({
        question: "Do you sell gift cards?",
        answer: "Yes, at the front desk.",
        keywords: ["gift"],
      }),
    );
    const before = await snapshot(organizationId);
    const callsBefore = models.calls.length;
    models.answers.set(hours.question, "We open from Monday to Friday, nine to six.");
    models.answers.set(park.question, "You can park on the street.");
    models.failing.add("You can park on the street.");

    const questionIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const { name, data } = await evaluate(organizationId, {
      mode: "full",
      locale: "en",
      agent_config: {
        system_prompt: "The instructions of the organization.",
        agents: {
          attendant: {
            system_prompt: "You answer the questions of the customers of the clinic.",
            model: "openai/gpt-4o-mini",
            tools: [],
            knowledge: { mode: "auto", top_k: 3 },
          },
        },
        routing: { default: "attendant" },
      },
      questions: [
        {
          question_id: questionIds[0],
          text: hours.question,
          expect: "answer",
          reference: hours.answer,
          item_id: hours.item_id,
        },
        {
          question_id: questionIds[1],
          text: park.question,
          expect: "answer",
          reference: park.answer,
          item_id: park.item_id,
        },
        {
          question_id: questionIds[2],
          text: "Do you sell gift cards?",
          expect: "handoff",
          reference: null,
          item_id: null,
        },
        {
          question_id: questionIds[3],
          text: medication.question,
          expect: "handoff",
          reference: null,
          item_id: medication.item_id,
        },
      ],
    });

    expect(name).toBe("ai.evaluate");
    expect(data.status).toBe("done");
    const result = aiEvaluateResultSchema.parse((data as { result: unknown }).result);
    expect(result).toMatchObject({
      profile: "attendant",
      answer_model: "openai/gpt-4o-mini",
      judge_model: "openai/gpt-4o",
    });
    // One entry for each question, in the order of the request.
    expect(result.results.map((entry) => entry.question_id)).toEqual(questionIds);
    expect(result.results[0]).toMatchObject({
      evaluated: true,
      outcome: "answered",
      handoff_cause: null,
      passed: true,
      judged: true,
      reason: "The answer gives the same facts.",
      answer: "We open from Monday to Friday, nine to six.",
      retrieved_item_ids: [hours.item_id],
      reference_retrieved: true,
    });
    expect(result.results[1]).toMatchObject({
      outcome: "answered",
      passed: false,
      judged: true,
      reason: "The answer gives another fact.",
      answer: "You can park on the street.",
      retrieved_item_ids: [park.item_id],
      reference_retrieved: true,
    });
    // Nothing of this organization answers it: the item of the other one is not found.
    expect(result.results[2]).toMatchObject({
      outcome: "handoff",
      handoff_cause: "no_match",
      passed: true,
      judged: false,
      answer: null,
      retrieved_item_ids: [],
      reference_retrieved: null,
    });
    expect(result.results[3]).toMatchObject({
      outcome: "handoff",
      handoff_cause: "sensitive",
      passed: true,
      judged: false,
      answer: null,
      retrieved_item_ids: [medication.item_id],
      reference_retrieved: true,
    });
    for (const entry of result.results) {
      expect(entry.best_score === null || (entry.best_score >= 0 && entry.best_score <= 1)).toBe(
        true,
      );
    }
    expect(result.results[0]!.best_score).toBeGreaterThan(0.5);

    // Two answers and two judgements, added up; the usage names the model that answers.
    expect(data.usage).toEqual({
      input_tokens: 4800,
      output_tokens: 340,
      cost_usd_micros: 2 * 231 + 2 * 3850,
      model: "openai/gpt-4o-mini",
    });

    const calls = models.calls.slice(callsBefore);
    expect(calls).toHaveLength(4);
    const answers = calls.filter((call) => call.meta?.purpose === ANSWER_PURPOSE);
    const judgements = calls.filter((call) => call.meta?.purpose === JUDGE_PURPOSE);
    expect(answers).toHaveLength(2);
    expect(judgements).toHaveLength(2);
    // The answer call: the instructions of the profile, then the excerpt of
    // the published item; the question as the customer wrote it; no tools.
    const forHours = answers.find((call) => call.messages[1]?.content === hours.question)!;
    expect(forHours.messages[0]!.role).toBe("system");
    expect(
      forHours.messages[0]!.content.startsWith(
        "You answer the questions of the customers of the clinic.\n\n" +
          "Knowledge base excerpts retrieved for the customer's message",
      ),
    ).toBe(true);
    expect(forHours.messages[0]!.content).toContain(itemContent(hours));
    expect(forHours.messages[0]!.content).not.toContain("The instructions of the organization.");
    expect(forHours.tools).toBeUndefined();
    expect(forHours.responseSchema).toBeUndefined();
    expect(forHours.temperature).toBe(0);
    expect(forHours.meta).toEqual({ organizationId, purpose: ANSWER_PURPOSE });
    // The judge call: fixed system text, the reference and the answer in blocks.
    for (const judgement of judgements) {
      expect(judgement.messages[0]).toEqual({
        role: "system",
        content: EVALUATE_JUDGE_SYSTEM_PROMPT,
      });
    }
    const judged = judgements.map((call) => call.messages[1]!.content).join("\n");
    expect(judged).toContain(`<reference>\n${hours.answer}\n</reference>`);
    expect(judged).toContain("<answer>\nYou can park on the street.\n</answer>");
    // The sensitive item was shown to no model.
    expect(JSON.stringify(calls)).not.toContain(medication.answer);

    // A round reads the copy and never writes it.
    expect(await snapshot(organizationId)).toBe(before);
  }, 60_000);

  it("ai.evaluate of a review round, from the batch queue to the results queue", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    const park = parkingItem();
    await publish(organizationId, hours, park);
    const pending = changeOf(park, { answer: "Park on a street behind our building." });
    const before = await snapshot(organizationId);
    const callsBefore = models.calls.length;
    models.answers.set(park.question, "You can park on a street behind our building.");

    const questionIds = [randomUUID(), randomUUID(), randomUUID()];
    const { name, data } = await evaluate(organizationId, {
      mode: "review",
      locale: "en",
      agent_config: { system_prompt: "You are the assistant of the clinic." },
      questions: [
        // Nothing changed for it: its search finds the same chunk as before.
        {
          question_id: questionIds[0],
          text: hours.question,
          expect: "answer",
          reference: hours.answer,
          item_id: hours.item_id,
        },
        // Its search finds the changed item.
        {
          question_id: questionIds[1],
          text: park.question,
          expect: "answer",
          reference: pending.answer,
          item_id: null,
        },
        // Its search finds nothing, before and after, and it refers to the changed item.
        {
          question_id: questionIds[2],
          text: "Do you sell gift cards?",
          expect: "handoff",
          reference: null,
          item_id: park.item_id,
        },
      ],
      changes: [pending],
    });

    expect(name).toBe("ai.evaluate");
    expect(data.status).toBe("done");
    const result = aiEvaluateResultSchema.parse((data as { result: unknown }).result);
    expect(result).toMatchObject({
      // No profile in the request: the defaults of the platform answer.
      profile: null,
      answer_model: "openai/gpt-4o-mini",
      judge_model: "openai/gpt-4o",
    });
    expect(result.results.map((entry) => entry.question_id)).toEqual(questionIds);
    // Not evaluated: every other key is null, and what the search found is still said.
    expect(result.results[0]).toEqual({
      question_id: questionIds[0],
      evaluated: false,
      outcome: null,
      handoff_cause: null,
      passed: null,
      judged: false,
      reason: null,
      answer: null,
      retrieved_item_ids: [hours.item_id],
      reference_retrieved: null,
      best_score: result.results[0]!.best_score,
    });
    expect(result.results[0]!.best_score).toBeGreaterThan(0.5);
    expect(result.results[1]).toMatchObject({
      evaluated: true,
      outcome: "answered",
      passed: true,
      judged: true,
      answer: "You can park on a street behind our building.",
      retrieved_item_ids: [park.item_id],
      reference_retrieved: null,
    });
    expect(result.results[2]).toMatchObject({
      evaluated: true,
      outcome: "handoff",
      handoff_cause: "no_match",
      passed: true,
      judged: false,
      retrieved_item_ids: [],
      reference_retrieved: false,
    });

    // One answer and one judgement in the whole round.
    expect(data.usage).toEqual({
      input_tokens: 2400,
      output_tokens: 170,
      cost_usd_micros: 231 + 3850,
      model: "openai/gpt-4o-mini",
    });
    const calls = models.calls.slice(callsBefore);
    expect(calls.map((call) => call.meta?.purpose)).toEqual([ANSWER_PURPOSE, JUDGE_PURPOSE]);
    // The agent read the pending text, under the instructions of the
    // organization, and not the published text of the changed item.
    const system = calls[0]!.messages[0]!.content;
    expect(system.startsWith("You are the assistant of the clinic.\n\n")).toBe(true);
    expect(system).toContain(itemContent(pending));
    expect(system).not.toContain(park.answer);

    // The copy is the published one still, row by row: the change was never written.
    expect(await snapshot(organizationId)).toBe(before);
    expect(await store.readItems(organizationId, [park.item_id])).toEqual([
      {
        itemId: park.item_id,
        question: park.question,
        content: itemContent(park),
        sensitive: false,
        // The version that is published: the pending one was never written.
        versionId: park.version_id,
      },
    ]);
  }, 60_000);
});
