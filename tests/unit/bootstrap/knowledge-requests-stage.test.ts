import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The two workers and the results queue are replaced: the stage is what is
// under test, and it must open no Redis connection here.
const queueMock = vi.hoisted(() => ({
  startKnowledgeWorker: vi.fn(),
  startKnowledgeBatchWorker: vi.fn(),
  createKnowledgeResultsQueue: vi.fn(),
}));
vi.mock("../../../src/integration/knowledge-queue.js", () => queueMock);

// The stage logs through the central logger factory.
const logSpies = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
}));
vi.mock("../../../src/config/logger.js", () => ({ createLogger: vi.fn(() => logSpies) }));

// `init-rag` builds the embedder of the search, which asks for the credential
// pool. A pool of the test: empty unless a test registers a key, and no
// provider is called here.
vi.mock("../../../src/integration/llm/credential-pool.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../../src/integration/llm/credential-pool.js")
  >("../../../src/integration/llm/credential-pool.js");
  const pool = new actual.CredentialPool();
  return { ...actual, getCredentialPool: () => pool };
});

// The gateway and the tasks are replaced: what the stage hands to each is
// what is under test.
const gatewayMock = vi.hoisted(() => ({ createLLMGateway: vi.fn() }));
vi.mock("../../../src/integration/llm-gateway.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/integration/llm-gateway.js")>(
    "../../../src/integration/llm-gateway.js",
  );
  return { ...actual, createLLMGateway: gatewayMock.createLLMGateway };
});
const tasksMock = vi.hoisted(() => ({ createKnowledgeTasks: vi.fn() }));
vi.mock("../../../src/knowledge/tasks/tasks.js", () => tasksMock);

import {
  buildStages,
  type BootstrapContext,
  type BootstrapStage,
} from "../../../src/bootstrap/stages.js";
import { resetEnvCacheForTests } from "../../../src/config/env.js";
import { getCredentialPool } from "../../../src/integration/llm/credential-pool.js";
import { PgFaqIndexStore } from "../../../src/knowledge/faq-index-store.js";
import { FaqKnowledgeIndexer } from "../../../src/knowledge/indexer.js";
import {
  KNOWLEDGE_BATCH_QUEUE_DEFAULT,
  KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
  KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
} from "../../../src/knowledge/messages.js";
import {
  getKnowledgeBatchWorker,
  getKnowledgeResultsQueue,
  getKnowledgeWorker,
  resetKnowledgeRegistryForTests,
} from "../../../src/knowledge/registry.js";
import { RecursiveChunker } from "../../../src/rag/chunker.js";
import { CachingEmbedder } from "../../../src/rag/embedder.js";
import { getRetriever, resetRetrieverForTests } from "../../../src/rag/registry.js";
import { PgVectorStore } from "../../../src/rag/vector-store.js";

const FLAGS = [
  "RAG_ENABLED",
  "KNOWLEDGE_REQUESTS_ENABLED",
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
  "KNOWLEDGE_WORKER_CONCURRENCY",
  "KNOWLEDGE_BATCH_QUEUE_NAME",
  "KNOWLEDGE_BATCH_WORKER_CONCURRENCY",
  "KNOWLEDGE_TASK_MODEL",
  "KNOWLEDGE_EVALUATION_PARALLELISM",
  "KNOWLEDGE_AUDIT_MIN_SIMILARITY",
  "KNOWLEDGE_AUDIT_MAX_GROUPS",
  "KNOWLEDGE_AUDIT_PARALLELISM",
  "EVALS_JUDGE_MODEL",
  "RAG_MIN_SCORE",
  "RAG_TOP_K_DEFAULT",
] as const;

function makeContext() {
  // `init-rag` asks whether the vector extension is there: it is.
  const db = { query: vi.fn(async () => ({ rows: [{ ok: 1 }], rowCount: 1 })) };
  const redis = { ping: vi.fn(async () => "PONG") };
  return { ctx: { db, redis } as unknown as BootstrapContext, db, redis };
}

function stageOf(stages: BootstrapStage[], name: string): BootstrapStage {
  const stage = stages.find((s) => s.name === name);
  if (!stage) throw new Error(`no stage ${name}`);
  return stage;
}

/** What the stage handed to `startKnowledgeWorker`. */
function workerOptions(): Record<string, unknown> {
  expect(queueMock.startKnowledgeWorker).toHaveBeenCalledTimes(1);
  return queueMock.startKnowledgeWorker.mock.calls[0]![0] as Record<string, unknown>;
}

/** What the stage handed to `startKnowledgeBatchWorker`. */
function batchWorkerOptions(): Record<string, unknown> {
  expect(queueMock.startKnowledgeBatchWorker).toHaveBeenCalledTimes(1);
  return queueMock.startKnowledgeBatchWorker.mock.calls[0]![0] as Record<string, unknown>;
}

describe("bootstrap stage init-knowledge-requests", () => {
  const saved: Record<string, string | undefined> = {};
  const fakeWorker = { close: vi.fn(async () => {}) };
  const fakeBatchWorker = { close: vi.fn(async () => {}) };
  const fakeQueue = { close: vi.fn(async () => {}) };
  const fakeGateway = { complete: vi.fn() };
  const fakeTasks = {
    suggestAnswer: vi.fn(),
    validate: vi.fn(),
    triage: vi.fn(),
    generateQuestions: vi.fn(),
    evaluate: vi.fn(),
    audit: vi.fn(),
    auditChat: vi.fn(),
  };

  /** The keys the process has: an obviously fake one for each provider named. */
  function setCredentials(providers: Array<"openai" | "gemini" | "anthropic">): void {
    for (const provider of ["openai", "gemini", "anthropic"] as const) {
      getCredentialPool().register(provider, providers.includes(provider) ? ["test-key"] : []);
    }
  }

  function setFlags(flags: Partial<Record<(typeof FLAGS)[number], string>>): void {
    for (const name of FLAGS) {
      const value = flags[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetEnvCacheForTests();
  }

  beforeEach(() => {
    for (const name of FLAGS) saved[name] = process.env[name];
    resetKnowledgeRegistryForTests();
    resetRetrieverForTests();
    queueMock.startKnowledgeWorker.mockReset().mockReturnValue(fakeWorker);
    queueMock.startKnowledgeBatchWorker.mockReset().mockReturnValue(fakeBatchWorker);
    queueMock.createKnowledgeResultsQueue.mockReset().mockReturnValue(fakeQueue);
    gatewayMock.createLLMGateway.mockReset().mockReturnValue(fakeGateway);
    tasksMock.createKnowledgeTasks.mockReset().mockReturnValue(fakeTasks);
    // The default provider of the tests is openai, and it has a key.
    setCredentials(["openai"]);
    for (const spy of Object.values(logSpies)) spy.mockClear();
    // The older stages announce themselves on the console.
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    for (const name of FLAGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    resetEnvCacheForTests();
    resetKnowledgeRegistryForTests();
    resetRetrieverForTests();
    setCredentials([]);
  });

  it("comes right after init-rag", () => {
    const names = buildStages(makeContext().ctx).map((s) => s.name);

    expect(names).toContain("init-knowledge-requests");
    expect(names.indexOf("init-knowledge-requests")).toBe(names.indexOf("init-rag") + 1);
    // Before the consumer of the executions starts.
    expect(names.indexOf("init-knowledge-requests")).toBeLessThan(names.indexOf("start-consumer"));
  });

  it("disabled (the default): logs one line and starts nothing", async () => {
    setFlags({});
    const { ctx } = makeContext();

    await stageOf(buildStages(ctx), "init-knowledge-requests").execute();

    expect(logSpies.info).toHaveBeenCalledTimes(1);
    expect(logSpies.info.mock.calls[0]?.at(-1)).toContain("KNOWLEDGE_REQUESTS_ENABLED=false");
    expect(queueMock.startKnowledgeWorker).not.toHaveBeenCalled();
    expect(queueMock.startKnowledgeBatchWorker).not.toHaveBeenCalled();
    expect(queueMock.createKnowledgeResultsQueue).not.toHaveBeenCalled();
    expect(getKnowledgeWorker()).toBeNull();
    expect(getKnowledgeBatchWorker()).toBeNull();
    expect(getKnowledgeResultsQueue()).toBeNull();
  });

  it('the string "false" is disabled, even with the search on', async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "false", RAG_ENABLED: "true" });
    const stages = buildStages(makeContext().ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    expect(queueMock.startKnowledgeWorker).not.toHaveBeenCalled();
    expect(getKnowledgeWorker()).toBeNull();
  });

  it("enabled without RAG_ENABLED=true: the stage throws and says why", async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true" });
    const stages = buildStages(makeContext().ctx);

    await stageOf(stages, "init-rag").execute();
    await expect(stageOf(stages, "init-knowledge-requests").execute()).rejects.toThrow(
      /KNOWLEDGE_REQUESTS_ENABLED=true requires RAG_ENABLED=true/,
    );

    expect(queueMock.startKnowledgeWorker).not.toHaveBeenCalled();
    expect(queueMock.startKnowledgeBatchWorker).not.toHaveBeenCalled();
    expect(queueMock.createKnowledgeResultsQueue).not.toHaveBeenCalled();
    expect(getKnowledgeWorker()).toBeNull();
    expect(getKnowledgeBatchWorker()).toBeNull();
    expect(getKnowledgeResultsQueue()).toBeNull();
  });

  it("enabled: starts the worker over the pool and the embedder of the search", async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true", RAG_ENABLED: "true" });
    const { ctx, db, redis } = makeContext();
    const stages = buildStages(ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    // The results queue is on the Redis of the bootstrap, under its default name.
    expect(queueMock.createKnowledgeResultsQueue).toHaveBeenCalledTimes(1);
    expect(queueMock.createKnowledgeResultsQueue).toHaveBeenCalledWith(
      redis,
      KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
    );

    const options = workerOptions();
    expect(options["requestsQueueName"]).toBe(KNOWLEDGE_REQUESTS_QUEUE_DEFAULT);
    expect(options["concurrency"]).toBe(2);
    expect(options["results"]).toBe(fakeQueue);
    expect(options["logger"]).toBe(logSpies);
    // The worker gets connection options, not the bootstrap client: BullMQ
    // then opens (and closes) the worker's own connections.
    expect(options["connection"]).toEqual({ url: process.env.REDIS_URL });

    // One embedder for the search and for the index: the vectors compare.
    const indexer = options["indexer"] as unknown as {
      store: unknown;
      chunker: unknown;
      embedder: unknown;
    };
    expect(indexer).toBeInstanceOf(FaqKnowledgeIndexer);
    const retriever = getRetriever() as unknown as { embedder: unknown };
    expect(retriever.embedder).toBeInstanceOf(CachingEmbedder);
    expect(indexer.embedder).toBe(retriever.embedder);
    expect(indexer.chunker).toBeInstanceOf(RecursiveChunker);
    expect(indexer.store).toBeInstanceOf(PgFaqIndexStore);
    expect((indexer.store as { pool: unknown }).pool).toBe(db);

    // Shutdown finds both handles.
    expect(getKnowledgeWorker()).toBe(fakeWorker);
    expect(getKnowledgeResultsQueue()).toBe(fakeQueue);
    // One line for each worker.
    expect(logSpies.info).toHaveBeenCalledTimes(2);
    expect(logSpies.info.mock.calls[0]?.[0]).toMatchObject({
      requests_queue: KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
      results_queue: KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
      concurrency: 2,
    });
  });

  it("enabled: starts the worker of the batch queue next to it, with the same parts", async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true", RAG_ENABLED: "true" });
    const { ctx } = makeContext();
    const stages = buildStages(ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    const options = workerOptions();
    const batch = batchWorkerOptions();
    // Its own queue and its own concurrency: one long request at a time.
    expect(batch["batchQueueName"]).toBe(KNOWLEDGE_BATCH_QUEUE_DEFAULT);
    expect(batch["concurrency"]).toBe(1);
    expect(batch).not.toHaveProperty("requestsQueueName");
    expect(options).not.toHaveProperty("batchQueueName");
    // Connection options of its own, as the first worker has.
    expect(batch["connection"]).toEqual({ url: process.env.REDIS_URL });
    // The same processor is made of the same parts: the indexer, the tasks,
    // the results queue and the logger of the first worker.
    expect(batch["indexer"]).toBe(options["indexer"]);
    expect(batch["tasks"]).toBe(fakeTasks);
    expect(batch["tasks"]).toBe(options["tasks"]);
    expect(batch["results"]).toBe(fakeQueue);
    expect(batch["logger"]).toBe(logSpies);
    // One results queue for the two workers.
    expect(queueMock.createKnowledgeResultsQueue).toHaveBeenCalledTimes(1);

    // Shutdown finds the three handles.
    expect(getKnowledgeWorker()).toBe(fakeWorker);
    expect(getKnowledgeBatchWorker()).toBe(fakeBatchWorker);
    expect(getKnowledgeResultsQueue()).toBe(fakeQueue);

    // Its own line of log: the queue and the concurrency.
    expect(logSpies.info).toHaveBeenCalledTimes(2);
    expect(logSpies.info.mock.calls[1]?.[0]).toEqual({
      batch_queue: KNOWLEDGE_BATCH_QUEUE_DEFAULT,
      results_queue: KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
      concurrency: 1,
    });
    expect(logSpies.info.mock.calls[1]?.at(-1)).toBe("knowledge batch worker started");
  });

  it("enabled: takes the queue names and the concurrency from the environment", async () => {
    setFlags({
      KNOWLEDGE_REQUESTS_ENABLED: "true",
      RAG_ENABLED: "true",
      KNOWLEDGE_REQUESTS_QUEUE_NAME: "test.knowledge.requests",
      KNOWLEDGE_RESULTS_QUEUE_NAME: "test.knowledge.results",
      KNOWLEDGE_WORKER_CONCURRENCY: "5",
      KNOWLEDGE_BATCH_QUEUE_NAME: "test.knowledge.batch",
      KNOWLEDGE_BATCH_WORKER_CONCURRENCY: "3",
    });
    const { ctx, redis } = makeContext();
    const stages = buildStages(ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    expect(queueMock.createKnowledgeResultsQueue).toHaveBeenCalledWith(
      redis,
      "test.knowledge.results",
    );
    const options = workerOptions();
    expect(options["requestsQueueName"]).toBe("test.knowledge.requests");
    expect(options["concurrency"]).toBe(5);
    const batch = batchWorkerOptions();
    expect(batch["batchQueueName"]).toBe("test.knowledge.batch");
    expect(batch["concurrency"]).toBe(3);
    expect(logSpies.info.mock.calls[1]?.[0]).toEqual({
      batch_queue: "test.knowledge.batch",
      results_queue: "test.knowledge.results",
      concurrency: 3,
    });
  });

  it("enabled: the tasks get the retriever of the search, the store of the index and one gateway", async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true", RAG_ENABLED: "true" });
    const { ctx } = makeContext();
    const stages = buildStages(ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    // No KNOWLEDGE_TASK_MODEL: the gateway is the one of the process default.
    expect(gatewayMock.createLLMGateway).toHaveBeenCalledTimes(1);
    expect(gatewayMock.createLLMGateway).toHaveBeenCalledWith({ default_model: undefined });

    const options = workerOptions();
    const indexer = options["indexer"] as unknown as { store: unknown };
    expect(tasksMock.createKnowledgeTasks).toHaveBeenCalledTimes(1);
    const deps = tasksMock.createKnowledgeTasks.mock.calls[0]![0] as Record<string, unknown>;
    expect(deps["gateway"]).toBe(fakeGateway);
    // The search the runtime uses, and the very store the index writes with.
    expect(deps["retriever"]).toBe(getRetriever());
    expect(getRetriever()).toBeDefined();
    expect(deps["store"]).toBe(indexer.store);
    expect(deps["store"]).toBeInstanceOf(PgFaqIndexStore);
    // The minimum score of the search of the platform, at its default.
    expect(deps["minScore"]).toBe(0.5);
    expect(options["tasks"]).toBe(fakeTasks);

    expect(logSpies.warn).not.toHaveBeenCalled();
    expect(logSpies.info).toHaveBeenCalledTimes(2);
    expect(logSpies.info.mock.calls[0]?.[0]).toMatchObject({
      tasks: true,
      task_model: "openai/gpt-4o-mini",
    });
  });

  it("enabled: the tasks get the minimum score of the search from RAG_MIN_SCORE", async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true", RAG_ENABLED: "true", RAG_MIN_SCORE: "0.65" });
    const stages = buildStages(makeContext().ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    const deps = tasksMock.createKnowledgeTasks.mock.calls[0]![0] as Record<string, unknown>;
    expect(deps["minScore"]).toBe(0.65);
  });

  it("enabled: an evaluation round gets the embedder and the vector store of the search and the chunker of the index", async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true", RAG_ENABLED: "true" });
    const { ctx, db } = makeContext();
    const stages = buildStages(ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    const deps = tasksMock.createKnowledgeTasks.mock.calls[0]![0] as Record<string, unknown>;
    const evaluation = deps["evaluation"] as Record<string, unknown>;
    const retriever = getRetriever() as unknown as { embedder: unknown; store: unknown };
    const indexer = workerOptions()["indexer"] as unknown as { chunker: unknown };
    // What `init-rag` made: the round searches as the runtime does.
    expect(evaluation["embedder"]).toBe(retriever.embedder);
    expect(evaluation["vectorStore"]).toBe(retriever.store);
    expect(evaluation["vectorStore"]).toBeInstanceOf(PgVectorStore);
    expect((evaluation["vectorStore"] as { pool: unknown }).pool).toBe(db);
    // A pending change is cut as a published item is: the very same chunker.
    expect(evaluation["chunker"]).toBe(indexer.chunker);
    expect(evaluation["chunker"]).toBeInstanceOf(RecursiveChunker);
    // The numbers of the process, at their defaults.
    expect(evaluation["defaults"]).toEqual({ topK: 5, minScore: 0.5 });
    expect(evaluation["parallelism"]).toBe(4);
    expect(evaluation["judgeModel"]).toBe("gpt-4o-mini");
    expect(evaluation["defaultModel"]).toBe("openai/gpt-4o-mini");
  });

  it("enabled: the numbers of an evaluation round come from the environment", async () => {
    setFlags({
      KNOWLEDGE_REQUESTS_ENABLED: "true",
      RAG_ENABLED: "true",
      KNOWLEDGE_EVALUATION_PARALLELISM: "9",
      EVALS_JUDGE_MODEL: "openai/gpt-4o",
      RAG_MIN_SCORE: "0.65",
      RAG_TOP_K_DEFAULT: "8",
      // The model of the tasks is not the one a round answers or judges with.
      KNOWLEDGE_TASK_MODEL: "gemini/gemini-2.0-flash",
    });
    setCredentials(["openai", "gemini"]);
    const stages = buildStages(makeContext().ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    const deps = tasksMock.createKnowledgeTasks.mock.calls[0]![0] as Record<string, unknown>;
    expect(deps["evaluation"]).toMatchObject({
      defaults: { topK: 8, minScore: 0.65 },
      parallelism: 9,
      judgeModel: "openai/gpt-4o",
      defaultModel: "openai/gpt-4o-mini",
    });
  });

  it("enabled: an audit report gets the embedder and the vector store of the search, the chunker of the index and its three numbers", async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true", RAG_ENABLED: "true" });
    const { ctx, db } = makeContext();
    const stages = buildStages(ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    const deps = tasksMock.createKnowledgeTasks.mock.calls[0]![0] as Record<string, unknown>;
    const audit = deps["audit"] as Record<string, unknown>;
    const retriever = getRetriever() as unknown as { embedder: unknown; store: unknown };
    const indexer = workerOptions()["indexer"] as unknown as { chunker: unknown; store: unknown };
    // What `init-rag` made: the vectors of a report compare with the ones of the copy.
    expect(audit["embedder"]).toBe(retriever.embedder);
    expect(audit["embedder"]).toBeInstanceOf(CachingEmbedder);
    expect(audit["vectorStore"]).toBe(retriever.store);
    expect(audit["vectorStore"]).toBeInstanceOf(PgVectorStore);
    expect((audit["vectorStore"] as { pool: unknown }).pool).toBe(db);
    // An item is cut as the index worker cut it: the very same chunker.
    expect(audit["chunker"]).toBe(indexer.chunker);
    expect(audit["chunker"]).toBeInstanceOf(RecursiveChunker);
    // The three numbers, at their defaults.
    expect(audit["minSimilarity"]).toBe(0.5);
    expect(audit["maxGroups"]).toBe(200);
    expect(audit["parallelism"]).toBe(4);
    // The report reads the items with the store of the tasks and calls their
    // gateway: it is given no other.
    expect(Object.keys(audit).sort()).toEqual([
      "chunker",
      "embedder",
      "maxGroups",
      "minSimilarity",
      "parallelism",
      "vectorStore",
    ]);
    expect(deps["store"]).toBe(indexer.store);
    expect(deps["gateway"]).toBe(fakeGateway);
    expect(gatewayMock.createLLMGateway).toHaveBeenCalledTimes(1);
  });

  it("enabled: the three numbers of an audit report come from the environment", async () => {
    setFlags({
      KNOWLEDGE_REQUESTS_ENABLED: "true",
      RAG_ENABLED: "true",
      KNOWLEDGE_AUDIT_MIN_SIMILARITY: "0.72",
      KNOWLEDGE_AUDIT_MAX_GROUPS: "40",
      KNOWLEDGE_AUDIT_PARALLELISM: "2",
      // The numbers of the search and of a round are not the ones of a report.
      RAG_MIN_SCORE: "0.65",
      KNOWLEDGE_EVALUATION_PARALLELISM: "9",
    });
    const stages = buildStages(makeContext().ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    const deps = tasksMock.createKnowledgeTasks.mock.calls[0]![0] as Record<string, unknown>;
    expect(deps["audit"]).toMatchObject({ minSimilarity: 0.72, maxGroups: 40, parallelism: 2 });
    expect(deps["minScore"]).toBe(0.65);
    expect(deps["evaluation"]).toMatchObject({ parallelism: 9 });
  });

  it("enabled: an evaluation round gets a factory of gateways, and none is made until a round asks", async () => {
    setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true", RAG_ENABLED: "true" });
    const stages = buildStages(makeContext().ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    // Only the gateway of the tasks was made at boot.
    expect(gatewayMock.createLLMGateway).toHaveBeenCalledTimes(1);
    const deps = tasksMock.createKnowledgeTasks.mock.calls[0]![0] as Record<string, unknown>;
    const { gatewayFor } = deps["evaluation"] as {
      gatewayFor: (model: string | undefined) => unknown;
    };

    // As an execution makes one: for the model named, or for the default of the process.
    expect(gatewayFor("openai/gpt-4o")).toBe(fakeGateway);
    expect(gatewayMock.createLLMGateway).toHaveBeenLastCalledWith({
      default_model: "openai/gpt-4o",
    });
    expect(gatewayFor(undefined)).toBe(fakeGateway);
    expect(gatewayMock.createLLMGateway).toHaveBeenLastCalledWith({ default_model: undefined });
    expect(gatewayMock.createLLMGateway).toHaveBeenCalledTimes(3);
  });

  it("enabled: the gateway of the tasks is made for KNOWLEDGE_TASK_MODEL", async () => {
    setFlags({
      KNOWLEDGE_REQUESTS_ENABLED: "true",
      RAG_ENABLED: "true",
      KNOWLEDGE_TASK_MODEL: "gemini/gemini-2.0-flash",
    });
    setCredentials(["openai", "gemini"]);
    const stages = buildStages(makeContext().ctx);

    await stageOf(stages, "init-rag").execute();
    await stageOf(stages, "init-knowledge-requests").execute();

    expect(gatewayMock.createLLMGateway).toHaveBeenCalledWith({
      default_model: "gemini/gemini-2.0-flash",
    });
    expect(workerOptions()["tasks"]).toBe(fakeTasks);
    expect(logSpies.info.mock.calls[0]?.[0]).toMatchObject({
      tasks: true,
      task_model: "gemini/gemini-2.0-flash",
    });
  });

  it.each([
    ["the default provider", {}, "openai"],
    [
      "the provider of KNOWLEDGE_TASK_MODEL",
      { KNOWLEDGE_TASK_MODEL: "gemini/gemini-2.0-flash" },
      "gemini",
    ],
  ])(
    "enabled with no key for %s: the worker starts without the tasks and says so",
    async (_label, flags, provider) => {
      setFlags({ KNOWLEDGE_REQUESTS_ENABLED: "true", RAG_ENABLED: "true", ...flags });
      // A key for every provider but the one the tasks would call.
      setCredentials(
        (["openai", "gemini", "anthropic"] as const).filter((other) => other !== provider),
      );
      const stages = buildStages(makeContext().ctx);

      await stageOf(stages, "init-rag").execute();
      await stageOf(stages, "init-knowledge-requests").execute();

      // The worker of the search copy starts all the same.
      const options = workerOptions();
      expect(options["indexer"]).toBeInstanceOf(FaqKnowledgeIndexer);
      expect(options["tasks"]).toBeUndefined();
      // So does the worker of the batch queue, with no tasks either: a long
      // request is answered failed with llm_failed, as a short one is.
      const batch = batchWorkerOptions();
      expect(batch["indexer"]).toBe(options["indexer"]);
      expect(batch["tasks"]).toBeUndefined();
      expect(getKnowledgeBatchWorker()).toBe(fakeBatchWorker);
      expect(gatewayMock.createLLMGateway).not.toHaveBeenCalled();
      expect(tasksMock.createKnowledgeTasks).not.toHaveBeenCalled();
      expect(getKnowledgeWorker()).toBe(fakeWorker);

      expect(logSpies.warn).toHaveBeenCalledTimes(1);
      expect(logSpies.warn.mock.calls[0]?.[0]).toEqual({ provider });
      expect(logSpies.warn.mock.calls[0]?.at(-1)).toContain("llm_failed");
      expect(logSpies.info.mock.calls[0]?.[0]).toMatchObject({ tasks: false });
    },
  );
});
