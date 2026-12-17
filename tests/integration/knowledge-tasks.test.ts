/**
 * The knowledge tasks that call a model, over a real search copy (contracts
 * 1.4.0 and 1.5.0): the search for the published items most like a text, the
 * read of the questions of the published items, one task from the requests
 * queue to the results queue, and one from the batch queue.
 *
 * Real Postgres with pgvector and real Redis (testcontainers), the real
 * worker, indexer, store, retriever and tasks. Two things are of the test.
 * The embedder: 1536 dimensions derived from the words of the text, so texts
 * that share words are near each other. The model: a gateway that answers
 * what the test scripted and records what it was sent. No provider is
 * called.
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
  aiGenerateQuestionsResultSchema,
  aiSuggestAnswerResultSchema,
  aiValidateResultSchema,
  knowledgeResultSchema,
  type IndexUpsertPayload,
  type KnowledgeResult,
} from "../../src/knowledge/messages.js";
import {
  GENERATE_SYSTEM_PROMPT,
  OFF_BASE_SYSTEM_PROMPT,
  SUGGEST_SYSTEM_PROMPT,
} from "../../src/knowledge/tasks/prompts.js";
import { findSimilarItems } from "../../src/knowledge/tasks/similar.js";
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

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => wordVector(text));
  }
}

/** A model that answers what the test scripted, in order, and records what it was sent. */
class ScriptedGateway implements LLMGateway {
  calls: LLMRequestOptions[] = [];
  private answers: string[] = [];

  /** The text of the next answers, in order. */
  script(...answers: string[]): void {
    this.answers.push(...answers);
  }

  async complete(options: LLMRequestOptions): Promise<LLMResponse> {
    this.calls.push(options);
    const content = this.answers.shift();
    if (content === undefined) throw new Error("the test scripted no answer for this call");
    return {
      content,
      tool_calls: [],
      usage: { input_tokens: 1200, output_tokens: 85, total_tokens: 1285 },
      model: "gpt-4o-mini",
      provider: "openai",
      latency_ms: 1,
    };
  }
}

/** The ids of the `<published_item>` blocks of a user message, in order. */
function shownItemIds(userMessage: string): string[] {
  return [...userMessage.matchAll(/<published_item id="([^"]*)">/g)].map((match) => match[1] ?? "");
}

/** The content of the `<covered_question>` blocks of a user message, in order. */
function coveredQuestions(userMessage: string): string[] {
  return [...userMessage.matchAll(/<covered_question>\n([\s\S]*?)\n<\/covered_question>/g)].map(
    (match) => match[1] ?? "",
  );
}

describe.skipIf(!RUN)("knowledge tasks (integration)", () => {
  const REQUESTS_QUEUE = "test.knowledge.tasks.requests";
  const BATCH_QUEUE = "test.knowledge.tasks.batch";
  const RESULTS_QUEUE = "test.knowledge.tasks.results";

  let pool: Pool;
  let teardown: () => Promise<void>;
  let requests: Queue;
  let batch: Queue;
  let resultsQueue: Queue<KnowledgeResult>;
  let knowledgeWorker: Worker;
  let knowledgeBatchWorker: Worker;
  let resultsConsumer: Worker<KnowledgeResult>;
  let store: PgFaqIndexStore;
  let indexer: FaqKnowledgeIndexer;
  let retriever: RagRetriever;
  let gateway: ScriptedGateway;

  /** Results by request id, and who is waiting for one. */
  const arrived = new Map<string, { name: string; data: KnowledgeResult }>();
  const waiting = new Map<string, (result: { name: string; data: KnowledgeResult }) => void>();

  beforeAll(async () => {
    const infra = await setupInfra({
      migrationsDir: join(__dirname, "..", "..", "migrations"),
    });
    pool = new Pool({ connectionString: infra.databaseUrl });
    const connection = { url: infra.redisUrl };

    const embedder = new WordEmbedder();
    const chunker = new RecursiveChunker();
    const vectorStore = new PgVectorStore(pool);
    store = new PgFaqIndexStore(pool);
    indexer = new FaqKnowledgeIndexer({ store, chunker, embedder });
    // The search the runtime uses: the same embedder, the generic store.
    retriever = new RagRetriever(embedder, vectorStore);
    gateway = new ScriptedGateway();

    requests = new Queue(REQUESTS_QUEUE, { connection });
    batch = new Queue(BATCH_QUEUE, { connection });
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

    // The two workers of a process: one set of tasks, one results queue.
    // No evaluation round and no audit report runs in this file (see
    // knowledge-evaluate.test.ts and knowledge-audit.test.ts): the tasks are
    // still made with what each needs, as the process makes them.
    const tasks = createKnowledgeTasks({
      gateway,
      retriever,
      store,
      minScore: 0.5,
      evaluation: {
        embedder,
        vectorStore,
        chunker,
        gatewayFor: () => gateway,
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
    knowledgeWorker = startKnowledgeWorker({
      connection,
      requestsQueueName: REQUESTS_QUEUE,
      indexer,
      tasks,
      results: resultsQueue,
      logger: pino({ level: "silent" }),
      concurrency: 2,
    });
    knowledgeBatchWorker = startKnowledgeBatchWorker({
      connection,
      batchQueueName: BATCH_QUEUE,
      indexer,
      tasks,
      results: resultsQueue,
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

  /**
   * Puts a request on a queue, as the backend does, and waits for its result:
   * the requests queue unless the test names the batch queue.
   */
  async function send(
    organizationId: string,
    kind: string,
    payload: unknown,
    queue: Queue = requests,
  ): Promise<{ name: string; data: KnowledgeResult }> {
    const requestId = randomUUID();
    await queue.add(
      kind,
      { request_id: requestId, organization_id: organizationId, kind, payload },
      { attempts: 1, removeOnComplete: true, removeOnFail: { age: 3600 } },
    );
    const result = await resultOf(requestId);
    expect(knowledgeResultSchema.safeParse(result.data).success).toBe(true);
    expect(result.data.request_id).toBe(requestId);
    expect(result.data.organization_id).toBe(organizationId);
    expect(result.data.kind).toBe(kind);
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

  const parking = (): IndexUpsertPayload =>
    upsertPayload({
      question: "Where can I park the car?",
      answer: "There is a garage next door.",
      keywords: ["parking"],
    });

  const medication = (): IndexUpsertPayload =>
    upsertPayload({
      question: "What are the opening hours for medication questions?",
      answer: "A person of the clinic answers medication questions.",
      keywords: ["medication"],
      sensitive: true,
    });

  /** Writes the items into the copy of the organization, as the index worker does. */
  async function publish(organizationId: string, ...items: IndexUpsertPayload[]): Promise<void> {
    for (const item of items) {
      expect(await indexer.upsert(organizationId, item)).toMatchObject({ applied: true });
    }
  }

  it("finds the published items most like a text, best first, in the copy of the organization only", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const park = parking();
    await publish(organizationId, hours, park);
    // The very same question, published by another organization.
    const theirs = upsertPayload();
    await publish(otherOrganizationId, theirs);

    const found = await findSimilarItems(
      { retriever, store },
      { organizationId, text: hours.question, limit: 5 },
    );

    // Both items of the organization, the one that asks the same first, and
    // each with what the copy holds of it.
    expect(found.map((item) => item.itemId)).toEqual([hours.item_id, park.item_id]);
    expect(found[0]).toMatchObject({
      itemId: hours.item_id,
      question: hours.question,
      content: itemContent(hours),
      sensitive: false,
    });
    expect(found[1]).toMatchObject({ question: park.question, content: itemContent(park) });
    expect(found[0]!.score).toBeGreaterThan(found[1]!.score);
    // No minimum score: the item about parking is there, however far it is.
    expect(found[1]!.score).toBeLessThan(0.5);

    // The other organization finds its own item, and only that one.
    const theirFound = await findSimilarItems(
      { retriever, store },
      { organizationId: otherOrganizationId, text: hours.question, limit: 5 },
    );
    expect(theirFound.map((item) => item.itemId)).toEqual([theirs.item_id]);

    // An organization with no copy finds nothing.
    expect(
      await findSimilarItems(
        { retriever, store },
        { organizationId: randomUUID(), text: hours.question, limit: 5 },
      ),
    ).toEqual([]);
  }, 60_000);

  it("returns up to the number asked for, and can leave one item out", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    const holidays = upsertPayload({
      question: "What are the opening hours on holidays?",
      answer: "On holidays the clinic opens from nine to one.",
      keywords: ["holidays"],
    });
    const park = parking();
    await publish(organizationId, hours, holidays, park);

    const two = await findSimilarItems(
      { retriever, store },
      { organizationId, text: hours.question, limit: 2 },
    );
    expect(two.map((item) => item.itemId)).toEqual([hours.item_id, holidays.item_id]);

    // The item the text comes from is left out, and the next ones take its place.
    const others = await findSimilarItems(
      { retriever, store },
      { organizationId, text: hours.question, limit: 2, excludeItemId: hours.item_id },
    );
    expect(others.map((item) => item.itemId)).toEqual([holidays.item_id, park.item_id]);
  }, 60_000);

  it("an item of several chunks is found once, with its whole text", async () => {
    const organizationId = randomUUID();
    // An answer long enough to be cut in more than one chunk.
    const long = upsertPayload({
      answer: Array.from({ length: 550 }, (_unused, index) => `hours${index % 7}`).join(" "),
    });
    await publish(organizationId, long, parking());
    const chunks = await pool.query(
      `SELECT 1
         FROM rag_chunks c
         JOIN rag_documents d ON d.id = c.document_id
        WHERE d.organization_id = $1 AND d.source = $2 AND d.external_id = $3`,
      [organizationId, FAQ_SOURCE, long.item_id],
    );
    expect(chunks.rowCount ?? 0).toBeGreaterThan(1);

    const found = await findSimilarItems(
      { retriever, store },
      { organizationId, text: long.question, limit: 5 },
    );

    expect(found.filter((item) => item.itemId === long.item_id)).toHaveLength(1);
    expect(found[0]).toMatchObject({ itemId: long.item_id, content: itemContent(long) });
    expect(found).toHaveLength(2);
  }, 60_000);

  it("a deleted item is not found", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    const park = parking();
    await publish(organizationId, hours, park);
    const query = { organizationId, text: hours.question, limit: 5 };
    expect((await findSimilarItems({ retriever, store }, query)).map((i) => i.itemId)).toContain(
      hours.item_id,
    );

    expect(await indexer.delete(organizationId, { item_id: hours.item_id, revision: 2 })).toEqual({
      deleted: true,
      applied: true,
    });

    // The tombstone is still a row of the copy, with no chunk: no search
    // finds it, and the read of the items does not return it either.
    const tombstone = await pool.query(
      "SELECT 1 FROM rag_documents WHERE organization_id = $1 AND source = $2 AND external_id = $3",
      [organizationId, FAQ_SOURCE, hours.item_id],
    );
    expect(tombstone.rowCount).toBe(1);
    const found = await findSimilarItems({ retriever, store }, query);
    expect(found.map((item) => item.itemId)).toEqual([park.item_id]);
    expect(await store.readItems(organizationId, [hours.item_id, park.item_id])).toEqual([
      {
        itemId: park.item_id,
        question: park.question,
        content: itemContent(park),
        sensitive: false,
        versionId: park.version_id,
      },
    ]);
  }, 60_000);

  it("a sensitive item is marked, and the read of the items is of one organization", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const sensitive = medication();
    await publish(organizationId, hours, sensitive);
    const theirs = upsertPayload();
    await publish(otherOrganizationId, theirs);

    const found = await findSimilarItems(
      { retriever, store },
      { organizationId, text: sensitive.question, limit: 5 },
    );

    expect(found.map((item) => [item.itemId, item.sensitive])).toEqual([
      [sensitive.item_id, true],
      [hours.item_id, false],
    ]);

    // An id of another organization is not read, whoever asks for it.
    expect(await store.readItems(organizationId, [theirs.item_id])).toEqual([]);
    const own = await store.readItems(organizationId, [sensitive.item_id, theirs.item_id]);
    expect(own.map((item) => item.itemId)).toEqual([sensitive.item_id]);
  }, 60_000);

  it("ai.suggest_answer, from the requests queue to the results queue", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const sensitive = medication();
    const park = parking();
    await publish(organizationId, hours, sensitive, park);
    const theirs = upsertPayload({ answer: "Every day, all day." });
    await publish(otherOrganizationId, theirs);

    const callsBefore = gateway.calls.length;
    // The model names an item it was shown, the sensitive one, an item of
    // another organization and an id of nothing at all.
    gateway.script(
      JSON.stringify({
        suggestion: "We open from Monday to Friday, from nine to six.",
        missing: ["The opening hours on Saturdays"],
        used_item_ids: [hours.item_id, sensitive.item_id, theirs.item_id, randomUUID()],
      }),
    );

    const { name, data } = await send(organizationId, "ai.suggest_answer", {
      question: "What are the opening hours on Saturdays?",
      category: "General",
      locale: "en",
      instructions: "Answer in a friendly tone.",
      services: [
        { name: "Consultation", duration_minutes: 30, price_amount: 120.5, currency: "BRL" },
      ],
    });

    expect(name).toBe("ai.suggest_answer");
    expect(data).toEqual({
      request_id: data.request_id,
      organization_id: organizationId,
      kind: "ai.suggest_answer",
      status: "done",
      result: {
        suggestion: "We open from Monday to Friday, from nine to six.",
        missing: ["The opening hours on Saturdays"],
        // Only the item that was shown to the model.
        used_item_ids: [hours.item_id],
        // The items of the organization that are not sensitive.
        compared: 2,
      },
      usage: {
        input_tokens: 1200,
        output_tokens: 85,
        cost_usd_micros: 231,
        model: "gpt-4o-mini",
      },
    });
    expect(
      aiSuggestAnswerResultSchema.safeParse((data as { result: unknown }).result).success,
    ).toBe(true);

    // One call, with the fixed system text and the content in the user message.
    expect(gateway.calls).toHaveLength(callsBefore + 1);
    const call = gateway.calls[callsBefore]!;
    expect(call.meta).toEqual({ organizationId, purpose: "knowledge:suggest" });
    expect(call.temperature).toBe(0);
    expect(call.messages[0]).toEqual({ role: "system", content: SUGGEST_SYSTEM_PROMPT });
    const user = call.messages[1]!.content;
    expect(user).toContain("What are the opening hours on Saturdays?");
    expect(user).toContain("Answer in a friendly tone.");
    expect(user).toContain("Consultation");
    // The model saw the two ordinary items of the organization: neither the
    // sensitive one nor the item of the other organization.
    expect([...shownItemIds(user)].sort()).toEqual([hours.item_id, park.item_id].sort());
    expect(user).toContain(itemContent(hours));
    expect(user).not.toContain(sensitive.answer);
    expect(user).not.toContain(theirs.answer);
  }, 60_000);

  it("ai.validate with nothing published to compare with calls no model", async () => {
    const organizationId = randomUUID();
    // The only published item is the item being edited.
    const edited = upsertPayload();
    await publish(organizationId, edited);
    const callsBefore = gateway.calls.length;

    const { name, data } = await send(organizationId, "ai.validate", {
      item_id: edited.item_id,
      version_id: randomUUID(),
      question: edited.question,
      answer: "Monday to Saturday, from nine to six.",
      category: "General",
      keywords: ["hours"],
      sensitive: false,
      locale: "en",
    });

    expect(name).toBe("ai.validate");
    expect(data).toMatchObject({
      status: "done",
      result: { verdict: "consistent", compared: 0, findings: [] },
    });
    expect(aiValidateResultSchema.safeParse((data as { result: unknown }).result).success).toBe(
      true,
    );
    // No model was called: no usage on the result.
    expect(data).not.toHaveProperty("usage");
    expect(gateway.calls).toHaveLength(callsBefore);
  }, 60_000);

  it("reads the questions of the published items of the organization, the ones written last first", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const park = parking();
    const sensitive = medication();
    await publish(organizationId, hours, park, sensitive);
    const theirs = upsertPayload({ question: "Do you open on Sundays?" });
    await publish(otherOrganizationId, theirs);

    // The three items of the organization, a sensitive one like any other.
    expect(await store.readQuestions(organizationId, 60)).toEqual([
      sensitive.question,
      park.question,
      hours.question,
    ]);
    // Up to the number asked for.
    expect(await store.readQuestions(organizationId, 2)).toEqual([
      sensitive.question,
      park.question,
    ]);
    // Another organization reads its own, and one with no copy reads nothing.
    expect(await store.readQuestions(otherOrganizationId, 60)).toEqual([theirs.question]);
    expect(await store.readQuestions(randomUUID(), 60)).toEqual([]);

    // An item published again comes first: it was written last.
    await publish(organizationId, {
      ...hours,
      revision: 2,
      answer: "Every day, from nine to six.",
    });
    expect(await store.readQuestions(organizationId, 60)).toEqual([
      hours.question,
      sensitive.question,
      park.question,
    ]);
  }, 60_000);

  it("the read of the questions leaves out a deleted item, another source and a document with no chunk", async () => {
    const organizationId = randomUUID();
    const hours = upsertPayload();
    const park = parking();
    await publish(organizationId, hours, park);

    // A document of another source, with a title and a chunk the search can find.
    const generic = new PgVectorStore(pool);
    const manualId = await generic.upsertDocument({
      organizationId,
      source: "manual",
      externalId: "handbook",
      title: "Is this a question of the FAQ?",
      content: "A page of a handbook.",
    });
    await generic.replaceChunks(manualId, [
      {
        documentId: manualId,
        organizationId,
        chunkIndex: 0,
        content: "A page of a handbook.",
        tokenCount: 5,
        embedding: wordVector("A page of a handbook."),
        embeddingModel: "test-word-embedder",
      },
    ]);
    // A document of the source faq that has a title and no chunk: no search finds it.
    await generic.upsertDocument({
      organizationId,
      source: FAQ_SOURCE,
      externalId: randomUUID(),
      title: "A question no search can find?",
      content: "An answer with no chunk.",
    });

    expect(await store.readQuestions(organizationId, 60)).toEqual([park.question, hours.question]);

    // A deleted item leaves a tombstone, which is a row of the copy still.
    expect(await indexer.delete(organizationId, { item_id: park.item_id, revision: 2 })).toEqual({
      deleted: true,
      applied: true,
    });
    const tombstone = await pool.query(
      "SELECT 1 FROM rag_documents WHERE organization_id = $1 AND source = $2 AND external_id = $3",
      [organizationId, FAQ_SOURCE, park.item_id],
    );
    expect(tombstone.rowCount).toBe(1);
    expect(await store.readQuestions(organizationId, 60)).toEqual([hours.question]);
  }, 60_000);

  it("ai.generate_questions, from the batch queue to the results queue", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const hours = upsertPayload();
    const park = parking();
    await publish(organizationId, hours, park);
    const theirs = upsertPayload({
      question: "Do you sell gift cards?",
      answer: "Yes, at the front desk.",
      keywords: ["gift"],
    });
    await publish(otherOrganizationId, theirs);

    const callsBefore = gateway.calls.length;
    gateway.script(
      // For the item: a new way of asking, a question the item already has
      // and a question for an item that is not of the request.
      JSON.stringify({
        questions: [
          { item_id: hours.item_id, text: "when does the clinic open" },
          { item_id: hours.item_id, text: "WHEN  are you open?" },
          { item_id: park.item_id, text: "is there a garage" },
        ],
      }),
      // Outside the base: one that only another organization answers, and one
      // that a published item of this organization answers.
      JSON.stringify({ questions: ["do you sell gift cards", "where can I park the car"] }),
    );

    const { name, data } = await send(
      organizationId,
      "ai.generate_questions",
      {
        locale: "en",
        items: [
          {
            item_id: hours.item_id,
            question: hours.question,
            answer: hours.answer,
            sensitive: false,
            want: 2,
            existing: ["When are you open?"],
          },
        ],
        off_base: { want: 2, existing: [] },
      },
      batch,
    );

    expect(name).toBe("ai.generate_questions");
    expect(data).toEqual({
      request_id: data.request_id,
      organization_id: organizationId,
      kind: "ai.generate_questions",
      status: "done",
      result: {
        questions: [
          { text: "when does the clinic open", item_id: hours.item_id },
          // The search of this organization finds nothing for it.
          { text: "do you sell gift cards", item_id: null },
        ],
        // The repeat, the question of another item and the one the base answers.
        dropped: 3,
      },
      // The two calls of the request, added up.
      usage: {
        input_tokens: 2400,
        output_tokens: 170,
        cost_usd_micros: 462,
        model: "gpt-4o-mini",
      },
    });
    expect(
      aiGenerateQuestionsResultSchema.safeParse((data as { result: unknown }).result).success,
    ).toBe(true);

    // Two calls: the items, then what the base does not answer.
    expect(gateway.calls).toHaveLength(callsBefore + 2);
    const [forItems, outside] = gateway.calls.slice(callsBefore);
    expect(forItems!.meta).toEqual({ organizationId, purpose: "knowledge:generate" });
    expect(forItems!.messages[0]).toEqual({ role: "system", content: GENERATE_SYSTEM_PROMPT });
    expect(forItems!.messages[1]!.content).toContain(hours.answer);
    expect(outside!.messages[0]).toEqual({ role: "system", content: OFF_BASE_SYSTEM_PROMPT });
    // What the base covers: the item of the request, then what the copy of
    // the organization holds besides it. Nothing of the other organization.
    expect(coveredQuestions(outside!.messages[1]!.content)).toEqual([
      hours.question,
      park.question,
    ]);
    expect(outside!.messages[1]!.content).not.toContain(theirs.question);
  }, 60_000);

  it("a short request that arrives on the batch queue is answered all the same", async () => {
    const organizationId = randomUUID();
    const edited = upsertPayload();
    await publish(organizationId, edited);

    const { name, data } = await send(
      organizationId,
      "ai.validate",
      {
        item_id: edited.item_id,
        version_id: randomUUID(),
        question: edited.question,
        answer: "Monday to Saturday, from nine to six.",
        category: "General",
        keywords: ["hours"],
        sensitive: false,
        locale: "en",
      },
      batch,
    );

    expect(name).toBe("ai.validate");
    expect(data).toMatchObject({
      status: "done",
      result: { verdict: "consistent", compared: 0, findings: [] },
    });
  }, 60_000);
});
