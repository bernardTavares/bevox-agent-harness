import { describe, expect, it, vi, type Mock } from "vitest";

// The real BullMQ, with a Worker and a Queue that open no connection:
// `UnrecoverableError` stays the real class, so `instanceof` works.
vi.mock("bullmq", async () => {
  const actual = await vi.importActual<typeof import("bullmq")>("bullmq");
  class FakeWorker {
    listeners: Record<string, (...args: unknown[]) => void> = {};
    constructor(
      public queueName: string,
      public processor: (job: unknown) => Promise<unknown>,
      public options: Record<string, unknown>,
    ) {}
    on(event: string, fn: (...args: unknown[]) => void): this {
      this.listeners[event] = fn;
      return this;
    }
    async close(): Promise<void> {}
  }
  class FakeQueue {
    constructor(
      public name: string,
      public options: Record<string, unknown>,
    ) {}
    async close(): Promise<void> {}
  }
  return { ...actual, Worker: FakeWorker, Queue: FakeQueue };
});

import { UnrecoverableError, type Job } from "bullmq";
import type { Logger } from "pino";

import {
  KNOWLEDGE_RESULT_JOB_OPTIONS,
  createKnowledgeProcessor,
  createKnowledgeResultsQueue,
  startKnowledgeWorker,
} from "../../../src/integration/knowledge-queue.js";
import { KnowledgeIndexError, type KnowledgeIndexer } from "../../../src/knowledge/indexer.js";
import {
  KNOWLEDGE_ERROR_MESSAGES,
  indexDeleteResultSchema,
  indexReconcileResultSchema,
  indexUpsertResultSchema,
  knowledgeResultSchema,
  type KnowledgeResult,
} from "../../../src/knowledge/messages.js";

// Made-up ids: the right shape for a UUID and nothing else.
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const ITEM = "33333333-3333-4333-8333-333333333333";
const OTHER_ITEM = "55555555-5555-4555-8555-555555555555";
const VERSION = "44444444-4444-4444-8444-444444444444";

// Strings that must never reach a log line or a result.
const MARKERS = {
  question: "MARKER-QUESTION-TEXT",
  answer: "MARKER-ANSWER-TEXT",
  keyword: "MARKER-KEYWORD-TEXT",
  category: "MARKER-CATEGORY-TEXT",
  error: "MARKER-ERROR-TEXT",
  instructions: "MARKER-INSTRUCTIONS-TEXT",
  service: "MARKER-SERVICE-TEXT",
  search: "MARKER-SEARCH-TEXT",
};

function upsertPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    item_id: ITEM,
    version_id: VERSION,
    revision: 3,
    question: `What are the opening hours? ${MARKERS.question}`,
    answer: `Monday to Friday. ${MARKERS.answer}`,
    keywords: ["hours", MARKERS.keyword],
    category: MARKERS.category,
    sensitive: false,
    ...over,
  };
}

// Invented content: no organization, service or person is real.
function suggestPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    question: `Do you open on Saturdays? ${MARKERS.question}`,
    category: MARKERS.category,
    locale: "pt-BR",
    instructions: `Answer in a friendly tone. ${MARKERS.instructions}`,
    services: [
      {
        name: `Consultation ${MARKERS.service}`,
        duration_minutes: 30,
        price_amount: 120.5,
        currency: "BRL",
      },
    ],
    ...over,
  };
}

function validatePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    item_id: ITEM,
    version_id: VERSION,
    question: `What are the opening hours? ${MARKERS.question}`,
    answer: `Monday to Friday. ${MARKERS.answer}`,
    category: MARKERS.category,
    keywords: ["hours", MARKERS.keyword],
    sensitive: false,
    locale: "pt-BR",
    ...over,
  };
}

function triagePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    text: `do you open on saturday ${MARKERS.search}`,
    locale: "pt-BR",
    candidates: [{ item_id: OTHER_ITEM, question: `Do you open on weekends? ${MARKERS.question}` }],
    ...over,
  };
}

function request(kind: string, payload: unknown, over: Record<string, unknown> = {}) {
  return { request_id: REQUEST_ID, organization_id: ORG, kind, payload, ...over };
}

/** A job as the worker sees it. `attempts` is what the producer asked for. */
function makeJob(
  data: unknown,
  over: { name?: string; attemptsMade?: number; attempts?: number } = {},
): Job {
  return {
    id: "job-1",
    name: over.name ?? (data as { kind?: string } | null)?.kind ?? "unknown",
    data,
    attemptsMade: over.attemptsMade ?? 0,
    opts: over.attempts === undefined ? {} : { attempts: over.attempts },
  } as unknown as Job;
}

type FakeIndexer = {
  [K in keyof KnowledgeIndexer]: Mock<KnowledgeIndexer[K]>;
};

function makeIndexer(): FakeIndexer {
  return {
    upsert: vi.fn<KnowledgeIndexer["upsert"]>(async () => ({
      chunks: 2,
      reembedded: true,
      applied: true,
    })),
    delete: vi.fn<KnowledgeIndexer["delete"]>(async () => ({ deleted: true, applied: true })),
    reconcile: vi.fn<KnowledgeIndexer["reconcile"]>(async () => ({ deleted: 4 })),
  };
}

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

function makeLogger() {
  const spies = Object.fromEntries(LEVELS.map((level) => [level, vi.fn()])) as Record<
    (typeof LEVELS)[number],
    Mock
  >;
  /** Everything the logger received, as text; an Error is written out with its message. */
  const everything = (): string =>
    JSON.stringify(
      LEVELS.flatMap((level) => spies[level].mock.calls),
      (_key, value: unknown) =>
        value instanceof Error
          ? { name: value.name, message: value.message, stack: value.stack, cause: value.cause }
          : value,
    );
  return { logger: spies as unknown as Logger, spies, everything };
}

function setup() {
  const indexer = makeIndexer();
  const add = vi.fn(async (_name: string, _data: KnowledgeResult, _opts?: unknown) => ({}));
  const { logger, spies, everything } = makeLogger();
  const processor = createKnowledgeProcessor({
    indexer,
    results: { add } as never,
    logger,
  });
  /** The one result that was published. */
  const published = (): { name: string; data: KnowledgeResult; opts: unknown } => {
    expect(add).toHaveBeenCalledTimes(1);
    const [name, data, opts] = add.mock.calls[0]!;
    return { name, data, opts };
  };
  return { indexer, add, logger, spies, everything, processor, published };
}

function expectNoMarker(text: string): void {
  for (const [field, marker] of Object.entries(MARKERS)) {
    expect(text.includes(marker), `the ${field} marker`).toBe(false);
  }
}

describe("knowledge worker: a valid request", () => {
  it("index.upsert: runs the indexer and publishes a done result named after the kind", async () => {
    const { indexer, processor, published } = setup();
    const data = request("index.upsert", upsertPayload());

    await processor(makeJob(data));

    expect(indexer.upsert).toHaveBeenCalledTimes(1);
    expect(indexer.upsert).toHaveBeenCalledWith(ORG, data.payload);
    const { name, data: result, opts } = published();
    expect(name).toBe("index.upsert");
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "index.upsert",
      status: "done",
      result: { item_id: ITEM, version_id: VERSION, chunks: 2, reembedded: true, applied: true },
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expect(indexUpsertResultSchema.safeParse((result as { result: unknown }).result).success).toBe(
      true,
    );
    expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
  });

  it("index.delete: publishes item_id, deleted and applied", async () => {
    const { indexer, processor, published } = setup();
    const data = request("index.delete", { item_id: ITEM, revision: 4 });

    await processor(makeJob(data));

    expect(indexer.delete).toHaveBeenCalledWith(ORG, { item_id: ITEM, revision: 4 });
    const { name, data: result } = published();
    expect(name).toBe("index.delete");
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "index.delete",
      status: "done",
      result: { item_id: ITEM, deleted: true, applied: true },
    });
    expect(indexDeleteResultSchema.safeParse((result as { result: unknown }).result).success).toBe(
      true,
    );
  });

  it("index.reconcile: publishes how many documents were removed", async () => {
    const { indexer, processor, published } = setup();
    const data = request("index.reconcile", { keep: [ITEM, OTHER_ITEM] });

    await processor(makeJob(data));

    expect(indexer.reconcile).toHaveBeenCalledWith(ORG, [ITEM, OTHER_ITEM]);
    const { name, data: result } = published();
    expect(name).toBe("index.reconcile");
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "index.reconcile",
      status: "done",
      result: { deleted: 4 },
    });
    expect(
      indexReconcileResultSchema.safeParse((result as { result: unknown }).result).success,
    ).toBe(true);
  });

  it("a request that changed nothing is still done, with applied false", async () => {
    const { indexer, processor, published } = setup();
    indexer.upsert.mockResolvedValueOnce({ chunks: 1, reembedded: false, applied: false });

    await processor(makeJob(request("index.upsert", upsertPayload())));

    expect(published().data).toMatchObject({
      status: "done",
      result: { chunks: 1, reembedded: false, applied: false },
    });
  });

  it("the data of the job decides, not its name", async () => {
    const { indexer, processor, published } = setup();
    const data = request("index.delete", { item_id: ITEM, revision: 4 });

    await processor(makeJob(data, { name: "index.upsert" }));

    expect(indexer.delete).toHaveBeenCalledTimes(1);
    expect(indexer.upsert).not.toHaveBeenCalled();
    expect(published().name).toBe("index.delete");
  });

  it("publishes each result with retention and a few attempts with backoff", () => {
    expect(KNOWLEDGE_RESULT_JOB_OPTIONS.removeOnComplete).toEqual({ age: 3600 });
    expect(KNOWLEDGE_RESULT_JOB_OPTIONS.removeOnFail).toEqual({ age: 86400 });
    expect(KNOWLEDGE_RESULT_JOB_OPTIONS.attempts).toBeGreaterThan(1);
    expect(KNOWLEDGE_RESULT_JOB_OPTIONS.backoff).toMatchObject({ type: "exponential" });
    expect(KNOWLEDGE_RESULT_JOB_OPTIONS.backoff.delay).toBeGreaterThan(0);
  });
});

describe("knowledge worker: invalid data", () => {
  it.each([
    ["a payload without revision", request("index.upsert", upsertPayload({ revision: undefined }))],
    ["an unknown key in the payload", request("index.upsert", upsertPayload({ draft: "x" }))],
    ["the payload of another kind", request("index.delete", upsertPayload())],
    ["no payload", { request_id: REQUEST_ID, organization_id: ORG, kind: "index.reconcile" }],
    ["an unknown key in the request", request("index.reconcile", { keep: [] }, { priority: 1 })],
  ])(
    "%s: publishes failed with invalid_payload and fails the job without retry",
    async (_label, data) => {
      const { indexer, processor, published } = setup();
      // On the queue the data is JSON: an undefined key is not there.
      const onTheWire = JSON.parse(JSON.stringify(data)) as { kind: string };

      const failure = await processor(makeJob(onTheWire, { attempts: 3 })).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(UnrecoverableError);
      expect(indexer.upsert).not.toHaveBeenCalled();
      expect(indexer.delete).not.toHaveBeenCalled();
      expect(indexer.reconcile).not.toHaveBeenCalled();
      const { name, data: result, opts } = published();
      expect(name).toBe(onTheWire.kind);
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: onTheWire.kind,
        status: "failed",
        error: { code: "invalid_payload", message: KNOWLEDGE_ERROR_MESSAGES.invalid_payload },
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it.each([
    ["a request id that is not a UUID", request("index.delete", {}, { request_id: "request-1" })],
    ["no request id", { organization_id: ORG, kind: "index.delete", payload: {} }],
    ["an organization id that is not a UUID", request("index.delete", {}, { organization_id: 7 })],
    ["no organization id", { request_id: REQUEST_ID, kind: "index.delete", payload: {} }],
    ["a kind outside the list", request("index.rebuild", { item_id: ITEM, revision: 1 })],
    ["no kind", { request_id: REQUEST_ID, organization_id: ORG, payload: {} }],
    ["data that is a string", "index.delete"],
    ["data that is a list", [request("index.delete", { item_id: ITEM, revision: 1 })]],
    ["no data", null],
  ])("%s: no result is possible, the job fails without retry", async (_label, data) => {
    const { indexer, add, processor } = setup();

    const failure = await processor(makeJob(data, { attempts: 3 })).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect(add).not.toHaveBeenCalled();
    expect(indexer.upsert).not.toHaveBeenCalled();
    expect(indexer.delete).not.toHaveBeenCalled();
    expect(indexer.reconcile).not.toHaveBeenCalled();
  });

  it("is retried when the failed result cannot be published", async () => {
    const { add, processor } = setup();
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);

    const failure = await processor(
      makeJob(request("index.delete", { item_id: ITEM }), { attempts: 3 }),
    ).catch((e: unknown) => e);

    // Not unrecoverable: the next attempt publishes the result.
    expect(failure).toBe(down);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);
  });
});

describe("knowledge worker: a request of a kind that calls a model", () => {
  // The three tasks are not in the worker yet: until they are, a valid
  // request of one of these kinds is answered `failed` with `internal`.
  const aiRequests = [
    ["ai.suggest_answer", suggestPayload()],
    ["ai.validate", validatePayload()],
    ["ai.triage", triagePayload()],
  ] as const;

  it.each(aiRequests)(
    "%s: publishes failed with internal and fails the job without retry",
    async (kind, payload) => {
      const { indexer, processor, published } = setup();

      const failure = await processor(makeJob(request(kind, payload), { attempts: 3 })).catch(
        (e: unknown) => e,
      );

      // Another attempt would end the same way: the job is not retried.
      expect(failure).toBeInstanceOf(UnrecoverableError);
      expect(indexer.upsert).not.toHaveBeenCalled();
      expect(indexer.delete).not.toHaveBeenCalled();
      expect(indexer.reconcile).not.toHaveBeenCalled();
      const { name, data: result, opts } = published();
      expect(name).toBe(kind);
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind,
        status: "failed",
        error: { code: "internal", message: KNOWLEDGE_ERROR_MESSAGES.internal },
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      // No model was called: the result carries no usage.
      expect(result).not.toHaveProperty("usage");
      expectNoMarker(JSON.stringify(result));
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it.each(aiRequests)(
    "%s: logs the ids, the kind and the code, and no content",
    async (kind, payload) => {
      const { processor, spies, everything } = setup();

      await processor(makeJob(request(kind, payload), { attempts: 3 })).catch(() => undefined);

      expect(spies.warn).toHaveBeenCalledTimes(1);
      expect(spies.warn.mock.calls[0]?.[0]).toEqual({
        job_id: "job-1",
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind,
        status: "failed",
        error_code: "internal",
      });
      expect(spies.info).not.toHaveBeenCalled();
      expect(spies.error).not.toHaveBeenCalled();
      // The instructions, the questions and the customer's search text stay out of the log.
      expectNoMarker(everything());
    },
  );

  it("the data of the job decides, not its name", async () => {
    const { indexer, processor, published } = setup();

    await processor(
      makeJob(request("ai.triage", triagePayload()), { name: "index.reconcile" }),
    ).catch(() => undefined);

    expect(indexer.reconcile).not.toHaveBeenCalled();
    expect(published()).toMatchObject({
      name: "ai.triage",
      data: { kind: "ai.triage", status: "failed", error: { code: "internal" } },
    });
  });

  it.each([
    ["a triage with no text", request("ai.triage", triagePayload({ text: undefined }))],
    ["an unknown key in a triage payload", request("ai.triage", triagePayload({ contact: "x" }))],
    ["a suggestion with the payload of a triage", request("ai.suggest_answer", triagePayload())],
    ["a validation with a revision", request("ai.validate", validatePayload({ revision: 3 }))],
  ])(
    "%s: out of the format, it is answered with invalid_payload, as an index request is",
    async (_label, data) => {
      const { processor, published, everything } = setup();
      // On the queue the data is JSON: an undefined key is not there.
      const onTheWire = JSON.parse(JSON.stringify(data)) as { kind: string };

      const failure = await processor(makeJob(onTheWire, { attempts: 3 })).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(UnrecoverableError);
      const { name, data: result } = published();
      expect(name).toBe(onTheWire.kind);
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: onTheWire.kind,
        status: "failed",
        error: { code: "invalid_payload", message: KNOWLEDGE_ERROR_MESSAGES.invalid_payload },
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expectNoMarker(everything());
    },
  );

  it("is retried when the failed result cannot be published", async () => {
    const { add, processor } = setup();
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);
    const job = makeJob(request("ai.validate", validatePayload()), { attempts: 3 });

    const failure = await processor(job).catch((e: unknown) => e);

    // Not unrecoverable: the next attempt publishes the result.
    expect(failure).toBe(down);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);

    await processor(job).catch(() => undefined);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]?.[1]).toMatchObject({
      kind: "ai.validate",
      status: "failed",
      error: { code: "internal" },
    });
  });

  it("an index request next to them still runs", async () => {
    const { indexer, add, processor } = setup();

    await processor(makeJob(request("ai.triage", triagePayload()))).catch(() => undefined);
    await processor(makeJob(request("index.delete", { item_id: ITEM, revision: 4 })));

    expect(indexer.delete).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]?.[1]).toMatchObject({ kind: "index.delete", status: "done" });
  });
});

describe("knowledge worker: the indexer fails", () => {
  const embedding = () =>
    new KnowledgeIndexError("embedding_failed", new Error(`provider: ${MARKERS.error}`));
  const storing = () =>
    new KnowledgeIndexError("store_failed", new Error(`database: ${MARKERS.error}`));

  it.each([
    ["the first of 3 attempts", 0],
    ["the second of 3 attempts", 1],
  ])("on %s it publishes nothing and passes the error on", async (_label, attemptsMade) => {
    const { indexer, add, processor } = setup();
    const boom = embedding();
    indexer.upsert.mockRejectedValueOnce(boom);

    const failure = await processor(
      makeJob(request("index.upsert", upsertPayload()), { attemptsMade, attempts: 3 }),
    ).catch((e: unknown) => e);

    expect(failure).toBe(boom);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);
    expect(add).not.toHaveBeenCalled();
  });

  it.each([
    ["an embedder failure", embedding, "embedding_failed"],
    ["a database failure", storing, "store_failed"],
    ["any other error", () => new TypeError(`bug: ${MARKERS.error}`), "internal"],
    ["something that is not an Error", () => `text: ${MARKERS.error}`, "internal"],
  ] as const)(
    "on the last attempt, %s publishes failed with %s and passes the error on",
    async (_label, makeError, code) => {
      const { indexer, processor, published } = setup();
      const boom: unknown = makeError();
      indexer.upsert.mockRejectedValueOnce(boom);

      const failure = await processor(
        makeJob(request("index.upsert", upsertPayload()), { attemptsMade: 2, attempts: 3 }),
      ).catch((e: unknown) => e);

      expect(failure).toBe(boom);
      const { name, data: result, opts } = published();
      expect(name).toBe("index.upsert");
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: "index.upsert",
        status: "failed",
        error: { code, message: KNOWLEDGE_ERROR_MESSAGES[code] },
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      // The sentence is fixed: never the text of the provider or of the database.
      expectNoMarker(JSON.stringify(result));
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it("a job with no attempts option has one attempt: the first failure is the last", async () => {
    const { indexer, processor, published } = setup();
    indexer.reconcile.mockRejectedValueOnce(storing());

    await expect(
      processor(makeJob(request("index.reconcile", { keep: [] }))),
    ).rejects.toBeInstanceOf(KnowledgeIndexError);

    expect(published().data).toMatchObject({
      kind: "index.reconcile",
      status: "failed",
      error: { code: "store_failed" },
    });
  });

  it("a delete that fails on its last attempt publishes failed for the delete", async () => {
    const { indexer, processor, published } = setup();
    indexer.delete.mockRejectedValueOnce(storing());

    await expect(
      processor(
        makeJob(request("index.delete", { item_id: ITEM, revision: 2 }), {
          attemptsMade: 0,
          attempts: 1,
        }),
      ),
    ).rejects.toBeInstanceOf(KnowledgeIndexError);

    expect(published()).toMatchObject({
      name: "index.delete",
      data: { kind: "index.delete", status: "failed", error: { code: "store_failed" } },
    });
  });
});

describe("knowledge worker: the result cannot be published", () => {
  it("fails the job with the error of the queue, so it is retried", async () => {
    const { indexer, add, processor } = setup();
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);
    const job = makeJob(request("index.upsert", upsertPayload()), { attempts: 3 });

    const failure = await processor(job).catch((e: unknown) => e);

    expect(failure).toBe(down);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);

    // The retry runs the operation again (it is idempotent) and publishes.
    await processor(job);
    expect(indexer.upsert).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]?.[1]).toMatchObject({ status: "done" });
  });

  it("fails the job with the error of the queue when the failed result of a last attempt is lost", async () => {
    const { indexer, add, processor } = setup();
    indexer.upsert.mockRejectedValueOnce(new KnowledgeIndexError("store_failed"));
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);

    const failure = await processor(
      makeJob(request("index.upsert", upsertPayload()), { attemptsMade: 2, attempts: 3 }),
    ).catch((e: unknown) => e);

    expect(failure).toBe(down);
  });
});

describe("knowledge worker: logs carry ids, the kind, the status, counts and the error code", () => {
  it("a done upsert logs the ids and the counts, and no content", async () => {
    const { processor, spies, everything } = setup();

    await processor(makeJob(request("index.upsert", upsertPayload()), { attempts: 3 }));

    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      job_id: "job-1",
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "index.upsert",
      item_id: ITEM,
      attempt: 1,
      attempts: 3,
      status: "done",
      chunks: 2,
      reembedded: true,
      applied: true,
    });
    expectNoMarker(everything());
  });

  it("a done delete and a done reconcile log their counts", async () => {
    const { processor, spies } = setup();

    await processor(makeJob(request("index.delete", { item_id: ITEM, revision: 4 })));
    await processor(makeJob(request("index.reconcile", { keep: [ITEM, OTHER_ITEM] })));

    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      kind: "index.delete",
      item_id: ITEM,
      status: "done",
      deleted: true,
      applied: true,
    });
    expect(spies.info.mock.calls[1]?.[0]).toMatchObject({
      kind: "index.reconcile",
      status: "done",
      keep: 2,
      deleted: 4,
    });
    // The list of items is not logged, only its size.
    expect(JSON.stringify(spies.info.mock.calls[1])).not.toContain(OTHER_ITEM);
  });

  it("a failure that will be retried logs the code, not the error text", async () => {
    const { indexer, processor, spies, everything } = setup();
    indexer.upsert.mockRejectedValueOnce(
      new KnowledgeIndexError(
        "embedding_failed",
        Object.assign(new Error(`provider echoed: ${MARKERS.error} ${MARKERS.answer}`), {
          name: "LLMProviderError",
          statusCode: 503,
        }),
      ),
    );

    await processor(
      makeJob(request("index.upsert", upsertPayload()), { attemptsMade: 0, attempts: 3 }),
    ).catch(() => undefined);

    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0]?.[0]).toEqual({
      job_id: "job-1",
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "index.upsert",
      item_id: ITEM,
      attempt: 1,
      attempts: 3,
      status: "retrying",
      error_code: "embedding_failed",
      cause_name: "LLMProviderError",
      cause_code: "503",
    });
    expect(spies.error).not.toHaveBeenCalled();
    expectNoMarker(everything());
  });

  it("a failure on the last attempt logs failed with the code, not the error text", async () => {
    const { indexer, processor, spies, everything } = setup();
    indexer.upsert.mockRejectedValueOnce(
      new KnowledgeIndexError(
        "store_failed",
        Object.assign(new Error(`value "${MARKERS.question}" is too long`), { code: "22001" }),
      ),
    );

    await processor(
      makeJob(request("index.upsert", upsertPayload()), { attemptsMade: 2, attempts: 3 }),
    ).catch(() => undefined);

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toMatchObject({
      request_id: REQUEST_ID,
      kind: "index.upsert",
      item_id: ITEM,
      attempt: 3,
      attempts: 3,
      status: "failed",
      error_code: "store_failed",
      cause_code: "22001",
    });
    expectNoMarker(everything());
  });

  it("never logs a cause code that is not a short code", async () => {
    const { indexer, processor, everything } = setup();
    indexer.upsert.mockRejectedValueOnce(
      Object.assign(new Error(`bug: ${MARKERS.error}`), {
        name: `Named after ${MARKERS.question}`,
        code: `code with ${MARKERS.answer}`,
      }),
    );

    await processor(makeJob(request("index.upsert", upsertPayload()))).catch(() => undefined);

    expectNoMarker(everything());
  });

  it("invalid data logs the ids it could read and the code, and no content", async () => {
    const { processor, spies, everything } = setup();
    const data = JSON.parse(
      JSON.stringify(request("index.upsert", upsertPayload({ revision: undefined }))),
    ) as unknown;

    await processor(makeJob(data)).catch(() => undefined);

    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0]?.[0]).toEqual({
      job_id: "job-1",
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "index.upsert",
      status: "failed",
      error_code: "invalid_payload",
    });
    expectNoMarker(everything());
  });

  it("invalid data with no readable ids logs the job id and the code", async () => {
    const { processor, spies, everything } = setup();
    const data = { request_id: MARKERS.question, kind: MARKERS.category, payload: upsertPayload() };

    await processor(makeJob(data, { name: "index.upsert" })).catch(() => undefined);

    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0]?.[0]).toEqual({
      job_id: "job-1",
      status: "failed",
      error_code: "invalid_payload",
    });
    expectNoMarker(everything());
  });

  it("a result that cannot be published logs the ids and the status, not the error text", async () => {
    const { add, processor, spies, everything } = setup();
    add.mockRejectedValueOnce(
      Object.assign(new Error(`cannot store ${MARKERS.answer}`), { code: "ECONNREFUSED" }),
    );

    await processor(makeJob(request("index.upsert", upsertPayload()), { attempts: 3 })).catch(
      () => undefined,
    );

    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0]?.[0]).toMatchObject({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "index.upsert",
      status: "done",
      cause_code: "ECONNREFUSED",
    });
    expectNoMarker(everything());
  });
});

describe("startKnowledgeWorker / createKnowledgeResultsQueue", () => {
  type FakeWorker = {
    queueName: string;
    processor: (job: unknown) => Promise<unknown>;
    options: Record<string, unknown>;
    listeners: Record<string, (...args: unknown[]) => void>;
  };

  function start(over: { concurrency?: number } = {}) {
    const indexer = makeIndexer();
    const add = vi.fn(async () => ({}));
    const made = makeLogger();
    const connection = { url: "redis://localhost:6379" };
    const worker = startKnowledgeWorker({
      connection,
      requestsQueueName: "test.knowledge.requests",
      indexer,
      results: { add } as never,
      logger: made.logger,
      ...over,
    }) as unknown as FakeWorker;
    return { worker, indexer, add, connection, ...made };
  }

  it("consumes the requests queue with the given connection and concurrency", () => {
    const { worker, connection } = start({ concurrency: 4 });

    expect(worker.queueName).toBe("test.knowledge.requests");
    expect(worker.options["connection"]).toBe(connection);
    expect(worker.options["concurrency"]).toBe(4);
  });

  it("uses the concurrency of the environment when none is given", () => {
    // KNOWLEDGE_WORKER_CONCURRENCY is not set in the tests: the default applies.
    expect(start().worker.options["concurrency"]).toBe(2);
  });

  it("keeps finished and failed jobs for the time the contract recommends when the producer set none", () => {
    const { worker } = start();

    expect(worker.options["removeOnComplete"]).toEqual({ age: 3600 });
    expect(worker.options["removeOnFail"]).toEqual({ age: 86400 });
  });

  it("the worker runs the processor of the requests", async () => {
    const { worker, indexer, add } = start();

    await worker.processor(makeJob(request("index.reconcile", { keep: [] })));

    expect(indexer.reconcile).toHaveBeenCalledWith(ORG, []);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("logs an error of the worker itself without its text", () => {
    const { worker, spies, everything } = start();

    worker.listeners["error"]?.(
      Object.assign(new Error(`lost ${MARKERS.error}`), { code: "ECONNRESET" }),
    );

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toEqual({
      cause_name: "Error",
      cause_code: "ECONNRESET",
    });
    expectNoMarker(everything());
  });

  it("creates the results queue by name on the given connection", () => {
    const connection = { url: "redis://localhost:6379" };
    const queue = createKnowledgeResultsQueue(connection, "test.knowledge.results") as unknown as {
      name: string;
      options: Record<string, unknown>;
    };

    expect(queue.name).toBe("test.knowledge.results");
    expect(queue.options["connection"]).toBe(connection);
  });
});
