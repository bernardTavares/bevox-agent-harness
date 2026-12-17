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
  KNOWLEDGE_BATCH_LOCK_OPTIONS,
  KNOWLEDGE_RESULT_JOB_OPTIONS,
  createKnowledgeProcessor,
  createKnowledgeResultsQueue,
  startKnowledgeBatchWorker,
  startKnowledgeWorker,
} from "../../../src/integration/knowledge-queue.js";
import { KnowledgeIndexError, type KnowledgeIndexer } from "../../../src/knowledge/indexer.js";
import {
  KNOWLEDGE_ERROR_MESSAGES,
  KNOWLEDGE_REQUEST_KINDS,
  aiAuditChatResultSchema,
  aiAuditResultSchema,
  aiEvaluateResultSchema,
  aiGenerateQuestionsResultSchema,
  aiSuggestAnswerResultSchema,
  aiTriageResultSchema,
  aiValidateResultSchema,
  indexDeleteResultSchema,
  indexReconcileResultSchema,
  indexUpsertResultSchema,
  knowledgeResultSchema,
  type KnowledgeResult,
} from "../../../src/knowledge/messages.js";
import { KnowledgeTaskError } from "../../../src/knowledge/tasks/errors.js";
import {
  AUDIT_CHAT_SYSTEM_PROMPT,
  AUDIT_SYSTEM_PROMPT,
  EVALUATE_JUDGE_SYSTEM_PROMPT,
  GENERATE_SYSTEM_PROMPT,
  OFF_BASE_SYSTEM_PROMPT,
} from "../../../src/knowledge/tasks/prompts.js";
import { createKnowledgeTasks, type KnowledgeTasks } from "../../../src/knowledge/tasks/tasks.js";
import { FakeLLMGateway } from "../../fakes/llm-gateway.fake.js";
import { makeAuditCopy, plane } from "../knowledge/tasks/audit-helpers.js";
import {
  VERSION_PUBLISHED,
  item,
  makeCopy,
  makeVectorCopy,
  queryVector,
  response,
  scored,
} from "../knowledge/tasks/helpers.js";

// Made-up ids: the right shape for a UUID and nothing else.
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const ITEM = "33333333-3333-4333-8333-333333333333";
const OTHER_ITEM = "55555555-5555-4555-8555-555555555555";
const VERSION = "44444444-4444-4444-8444-444444444444";
const OTHER_VERSION = "77777777-7777-4777-8777-777777777777";
const QUESTION = "66666666-6666-4666-8666-666666666666";

// Strings that must never reach a log line. What a request or a failure
// carries (the first eleven) never reaches a result either. What a task that
// calls a model produced (the last ten) is carried by the result of an
// `ai.*` kind, and by no log line.
const MARKERS = {
  question: "MARKER-QUESTION-TEXT",
  answer: "MARKER-ANSWER-TEXT",
  keyword: "MARKER-KEYWORD-TEXT",
  category: "MARKER-CATEGORY-TEXT",
  error: "MARKER-ERROR-TEXT",
  instructions: "MARKER-INSTRUCTIONS-TEXT",
  service: "MARKER-SERVICE-TEXT",
  search: "MARKER-SEARCH-TEXT",
  published: "MARKER-PUBLISHED-ITEM-TEXT",
  message: "MARKER-AUDITOR-MESSAGE-TEXT",
  history: "MARKER-AUDITOR-HISTORY-TEXT",
  suggestion: "MARKER-SUGGESTION-TEXT",
  missing: "MARKER-MISSING-TEXT",
  explanation: "MARKER-EXPLANATION-TEXT",
  newQuestion: "MARKER-NEW-QUESTION-TEXT",
  newCategory: "MARKER-NEW-CATEGORY-TEXT",
  generated: "MARKER-GENERATED-QUESTION-TEXT",
  agentAnswer: "MARKER-AGENT-ANSWER-TEXT",
  judgeReason: "MARKER-JUDGE-REASON-TEXT",
  fix: "MARKER-FIX-TEXT",
  auditorAnswer: "MARKER-AUDITOR-ANSWER-TEXT",
};

/** What one model call used, as a task reports it. */
const USAGE = {
  input_tokens: 1200,
  output_tokens: 85,
  cost_usd_micros: 231,
  model: "gpt-4o-mini",
};

// What the fake tasks answer: the content of each carries a marker.
const SUGGEST_RESULT = {
  suggestion: `Yes, on Saturdays too. ${MARKERS.suggestion}`,
  missing: [`The hours on holidays ${MARKERS.missing}`],
  used_item_ids: [OTHER_ITEM],
  compared: 3,
};
const VALIDATE_RESULT = {
  verdict: "findings" as const,
  compared: 4,
  findings: [
    {
      type: "contradiction" as const,
      item_id: OTHER_ITEM,
      explanation: `The published item gives another hour. ${MARKERS.explanation}`,
    },
  ],
};
const TRIAGE_RESULT = {
  outcome: "new" as const,
  question: `Do you open on Saturdays? ${MARKERS.newQuestion}`,
  category: MARKERS.newCategory,
};
const GENERATE_RESULT = {
  questions: [
    { text: `when do you open ${MARKERS.generated}`, item_id: ITEM },
    { text: `do you sell gift cards ${MARKERS.generated}`, item_id: null },
  ],
  dropped: 3,
};

const EVALUATE_RESULT = {
  profile: null,
  answer_model: "openai/gpt-4o-mini",
  judge_model: "openai/gpt-4o",
  results: [
    {
      question_id: QUESTION,
      evaluated: true,
      outcome: "answered" as const,
      handoff_cause: null,
      passed: true,
      judged: true,
      reason: `The same days. ${MARKERS.judgeReason}`,
      answer: `From Monday to Friday. ${MARKERS.agentAnswer}`,
      retrieved_item_ids: [ITEM],
      reference_retrieved: true,
      best_score: 0.82,
    },
  ],
};
/** What a round of one answer and one judgement used: the model named is the one that answers. */
const ROUND_USAGE = {
  input_tokens: 2400,
  output_tokens: 170,
  cost_usd_micros: 4081,
  model: "openai/gpt-4o-mini",
};

/** What a report of the auditor answers: one finding, with a fix. */
const AUDIT_RESULT = {
  audited: 2,
  skipped: 0,
  groups: 1,
  groups_left_out: 0,
  findings: [
    {
      type: "contradiction" as const,
      severity: "high" as const,
      items: [
        { item_id: ITEM, version_id: VERSION },
        { item_id: OTHER_ITEM, version_id: OTHER_VERSION },
      ],
      explanation: `One says closed on Saturdays, the other open. ${MARKERS.explanation}`,
      fix: {
        kind: "rewrite" as const,
        item_id: ITEM,
        question: `Do you open on Saturdays? ${MARKERS.fix}`,
        answer: `Yes, in the morning. ${MARKERS.fix}`,
      },
    },
  ],
  findings_left_out: 0,
};

/** What a conversation with the auditor answers: the answer, the items it is about and a proposal. */
const AUDIT_CHAT_RESULT = {
  answer: `They do not say the same thing. ${MARKERS.auditorAnswer}`,
  cited_item_ids: [ITEM, OTHER_ITEM],
  proposal: AUDIT_RESULT.findings[0],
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

// The two kinds of the batch queue (contract 1.5.0).
function generatePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    locale: "pt-BR",
    items: [
      {
        item_id: ITEM,
        question: `What are the opening hours? ${MARKERS.question}`,
        answer: `Monday to Friday. ${MARKERS.answer}`,
        sensitive: false,
        want: 3,
        existing: [`When do you open? ${MARKERS.question}`],
      },
    ],
    off_base: { want: 2, existing: [`Do you sell gift cards? ${MARKERS.question}`] },
    ...over,
  };
}

function evaluatePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: "full",
    locale: "pt-BR",
    agent_config: { system_prompt: `You are the assistant. ${MARKERS.instructions}` },
    questions: [
      {
        question_id: QUESTION,
        text: `When do you open? ${MARKERS.question}`,
        expect: "answer",
        reference: `Monday to Friday. ${MARKERS.answer}`,
        item_id: ITEM,
      },
    ],
    ...over,
  };
}

/** A review round: a full one with a pending change laid over what is published. */
function reviewPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return evaluatePayload({
    mode: "review",
    changes: [
      {
        item_id: ITEM,
        version_id: VERSION,
        question: `What are the opening hours? ${MARKERS.question}`,
        answer: `Monday to Saturday. ${MARKERS.answer}`,
        keywords: ["hours", MARKERS.keyword],
        category: MARKERS.category,
        sensitive: false,
      },
    ],
    ...over,
  });
}

// The two kinds of the auditor (contract 1.6.0).
function auditPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    locale: "pt-BR",
    published: [{ item_id: ITEM, version_id: VERSION }],
    in_review: [
      {
        item_id: OTHER_ITEM,
        version_id: OTHER_VERSION,
        question: `Do you open on Saturdays? ${MARKERS.question}`,
        answer: `Yes, in the morning. ${MARKERS.answer}`,
        keywords: ["saturday", MARKERS.keyword],
        category: MARKERS.category,
        sensitive: false,
      },
    ],
    ...over,
  };
}

function auditChatPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    locale: "pt-BR",
    message: `Do these two items say the same thing? ${MARKERS.message}`,
    history: [
      { role: "user", text: `Which items talk about Saturdays? ${MARKERS.history}` },
      { role: "assistant", text: `Two of them do. ${MARKERS.history}` },
    ],
    item_ids: [ITEM, OTHER_ITEM],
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

type FakeTasks = {
  [K in keyof KnowledgeTasks]: Mock<KnowledgeTasks[K]>;
};

function makeTasks(): FakeTasks {
  return {
    suggestAnswer: vi.fn<KnowledgeTasks["suggestAnswer"]>(async () => ({
      result: SUGGEST_RESULT,
      usage: USAGE,
    })),
    validate: vi.fn<KnowledgeTasks["validate"]>(async () => ({
      result: VALIDATE_RESULT,
      usage: USAGE,
    })),
    triage: vi.fn<KnowledgeTasks["triage"]>(async () => ({ result: TRIAGE_RESULT, usage: USAGE })),
    generateQuestions: vi.fn<KnowledgeTasks["generateQuestions"]>(async () => ({
      result: GENERATE_RESULT,
      usage: USAGE,
      calls: 2,
    })),
    evaluate: vi.fn<KnowledgeTasks["evaluate"]>(async () => ({
      result: EVALUATE_RESULT,
      usage: USAGE,
      calls: 2,
    })),
    audit: vi.fn<KnowledgeTasks["audit"]>(async () => ({
      result: AUDIT_RESULT,
      usage: USAGE,
      calls: 1,
    })),
    auditChat: vi.fn<KnowledgeTasks["auditChat"]>(async () => ({
      result: AUDIT_CHAT_RESULT,
      usage: USAGE,
      shown: 3,
    })),
  };
}

/** Every task of the fakes, by the name of its method. */
const TASK_METHODS = [
  "suggestAnswer",
  "validate",
  "triage",
  "generateQuestions",
  "evaluate",
  "audit",
  "auditChat",
] as const;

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

/** `tasks: null` is a worker with no model for the tasks; a `KnowledgeTasks` replaces the fakes. */
function setup(over: { tasks?: KnowledgeTasks | null } = {}) {
  const indexer = makeIndexer();
  const tasks = makeTasks();
  const given = over.tasks === undefined ? tasks : over.tasks;
  const add = vi.fn(async (_name: string, _data: KnowledgeResult, _opts?: unknown) => ({}));
  const { logger, spies, everything } = makeLogger();
  const processor = createKnowledgeProcessor({
    indexer,
    ...(given === null ? {} : { tasks: given }),
    results: { add } as never,
    logger,
  });
  /** The one result that was published. */
  const published = (): { name: string; data: KnowledgeResult; opts: unknown } => {
    expect(add).toHaveBeenCalledTimes(1);
    const [name, data, opts] = add.mock.calls[0]!;
    return { name, data, opts };
  };
  return { indexer, tasks, add, logger, spies, everything, processor, published };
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
  const aiRequests = [
    ["ai.suggest_answer", suggestPayload(), "suggestAnswer", SUGGEST_RESULT],
    ["ai.validate", validatePayload(), "validate", VALIDATE_RESULT],
    ["ai.triage", triagePayload(), "triage", TRIAGE_RESULT],
    ["ai.generate_questions", generatePayload(), "generateQuestions", GENERATE_RESULT],
    ["ai.evaluate", evaluatePayload(), "evaluate", EVALUATE_RESULT],
    ["ai.evaluate", reviewPayload(), "evaluate", EVALUATE_RESULT],
    ["ai.audit", auditPayload(), "audit", AUDIT_RESULT],
    ["ai.audit_chat", auditChatPayload(), "auditChat", AUDIT_CHAT_RESULT],
  ] as const;
  const strictSchemas = {
    "ai.suggest_answer": aiSuggestAnswerResultSchema,
    "ai.validate": aiValidateResultSchema,
    "ai.triage": aiTriageResultSchema,
    "ai.generate_questions": aiGenerateQuestionsResultSchema,
    "ai.evaluate": aiEvaluateResultSchema,
    "ai.audit": aiAuditResultSchema,
    "ai.audit_chat": aiAuditChatResultSchema,
  };

  it.each(aiRequests)(
    "%s: runs its task and publishes a done result with the usage",
    async (kind, payload, method, expected) => {
      const { indexer, tasks, processor, published } = setup();

      await processor(makeJob(request(kind, payload), { attempts: 3 }));

      // The task of the kind, with the organization of the request and its payload.
      expect(tasks[method]).toHaveBeenCalledTimes(1);
      expect(tasks[method]).toHaveBeenCalledWith(ORG, payload);
      for (const other of TASK_METHODS) {
        if (other !== method) expect(tasks[other]).not.toHaveBeenCalled();
      }
      // The search copy is left as it is.
      expect(indexer.upsert).not.toHaveBeenCalled();
      expect(indexer.delete).not.toHaveBeenCalled();
      expect(indexer.reconcile).not.toHaveBeenCalled();

      const { name, data: result, opts } = published();
      expect(name).toBe(kind);
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind,
        status: "done",
        result: expected,
        usage: USAGE,
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expect(strictSchemas[kind].safeParse((result as { result: unknown }).result).success).toBe(
        true,
      );
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it("a task that called no model publishes a done result with no usage", async () => {
    const { tasks, processor, published } = setup();
    tasks.validate.mockResolvedValueOnce({
      result: { verdict: "consistent", compared: 0, findings: [] },
    });

    await processor(makeJob(request("ai.validate", validatePayload())));

    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.validate",
      status: "done",
      result: { verdict: "consistent", compared: 0, findings: [] },
    });
    expect(result).not.toHaveProperty("usage");
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
  });

  it("the data of the job decides, not its name", async () => {
    const { indexer, tasks, processor, published } = setup();

    await processor(makeJob(request("ai.triage", triagePayload()), { name: "index.reconcile" }));

    expect(indexer.reconcile).not.toHaveBeenCalled();
    expect(tasks.triage).toHaveBeenCalledTimes(1);
    expect(published()).toMatchObject({
      name: "ai.triage",
      data: { kind: "ai.triage", status: "done" },
    });
  });

  it("the result carries what the task produced, and nothing of the request", async () => {
    const { processor, published } = setup();

    await processor(makeJob(request("ai.suggest_answer", suggestPayload())));

    const text = JSON.stringify(published().data);
    expect(text).toContain(MARKERS.suggestion);
    expect(text).toContain(MARKERS.missing);
    for (const marker of [MARKERS.question, MARKERS.instructions, MARKERS.service]) {
      expect(text).not.toContain(marker);
    }
  });

  it.each([
    ["a triage with no text", request("ai.triage", triagePayload({ text: undefined }))],
    ["an unknown key in a triage payload", request("ai.triage", triagePayload({ contact: "x" }))],
    ["a suggestion with the payload of a triage", request("ai.suggest_answer", triagePayload())],
    ["a validation with a revision", request("ai.validate", validatePayload({ revision: 3 }))],
    [
      "a generation that asks for nothing",
      request(
        "ai.generate_questions",
        generatePayload({ items: [], off_base: { want: 0, existing: [] } }),
      ),
    ],
    [
      "an unknown key in a generation payload",
      request("ai.generate_questions", generatePayload({ contact: "x" })),
    ],
    ["a full round with changes", request("ai.evaluate", reviewPayload({ mode: "full" }))],
    ["a review round with no changes", request("ai.evaluate", evaluatePayload({ mode: "review" }))],
    ["a round with no questions", request("ai.evaluate", evaluatePayload({ questions: [] }))],
    ["a round with the payload of a generation", request("ai.evaluate", generatePayload())],
    [
      "a round whose agent profiles a dispatch would refuse",
      request(
        "ai.evaluate",
        evaluatePayload({ agent_config: { agents: {}, routing: { default: "human" } } }),
      ),
    ],
  ])(
    "%s: out of the format, it is answered with invalid_payload, as an index request is",
    async (_label, data) => {
      const { tasks, processor, published, everything } = setup();
      // On the queue the data is JSON: an undefined key is not there.
      const onTheWire = JSON.parse(JSON.stringify(data)) as { kind: string };

      const failure = await processor(makeJob(onTheWire, { attempts: 3 })).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(UnrecoverableError);
      // No task runs, so no model is paid for.
      for (const method of TASK_METHODS) expect(tasks[method]).not.toHaveBeenCalled();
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

  it("an index request next to them still runs", async () => {
    const { indexer, add, processor } = setup();

    await processor(makeJob(request("ai.triage", triagePayload())));
    await processor(makeJob(request("index.delete", { item_id: ITEM, revision: 4 })));

    expect(indexer.delete).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[0]?.[1]).toMatchObject({ kind: "ai.triage", status: "done" });
    expect(add.mock.calls[1]?.[1]).toMatchObject({ kind: "index.delete", status: "done" });
    // The result of an index kind never carries usage.
    expect(add.mock.calls[1]?.[1]).not.toHaveProperty("usage");
  });
});

describe("knowledge worker: the result of a task is checked before it is published", () => {
  it.each([
    [
      "ai.suggest_answer",
      suggestPayload(),
      "suggestAnswer",
      { ...SUGGEST_RESULT, draft: `not of the contract ${MARKERS.suggestion}` },
    ],
    [
      "ai.validate",
      validatePayload(),
      "validate",
      // The list does not agree with the verdict.
      { ...VALIDATE_RESULT, verdict: "consistent" },
    ],
    ["ai.triage", triagePayload(), "triage", { outcome: "new", question: "A question?" }],
    [
      "ai.generate_questions",
      generatePayload(),
      "generateQuestions",
      // A question with no text, and a key that is not of the contract.
      { questions: [{ text: "", item_id: ITEM }], dropped: 0, note: MARKERS.generated },
    ],
    [
      "ai.evaluate",
      evaluatePayload(),
      "evaluate",
      // An entry that says it was judged and carries no sentence of the judge.
      {
        ...EVALUATE_RESULT,
        results: [{ ...EVALUATE_RESULT.results[0], reason: null }],
      },
    ],
    [
      "ai.audit",
      auditPayload(),
      "audit",
      // A finding about one item only.
      {
        ...AUDIT_RESULT,
        findings: [
          { ...AUDIT_RESULT.findings[0], items: [AUDIT_RESULT.findings[0]!.items[0]], fix: null },
        ],
      },
    ],
    [
      "ai.audit_chat",
      auditChatPayload(),
      "auditChat",
      // An item cited twice, and a key that is not of the contract.
      { ...AUDIT_CHAT_RESULT, cited_item_ids: [ITEM, ITEM], note: MARKERS.auditorAnswer },
    ],
  ] as const)(
    "%s: a result that is not the one of its kind is never published",
    async (kind, payload, method, wrong) => {
      const { tasks, add, processor, published } = setup();
      tasks[method].mockResolvedValue({ result: wrong, usage: USAGE } as never);

      // Not the last attempt: nothing is published.
      const first = await processor(
        makeJob(request(kind, payload), { attemptsMade: 0, attempts: 2 }),
      ).catch((e: unknown) => e);
      expect(first).toBeInstanceOf(Error);
      expect(first).not.toBeInstanceOf(UnrecoverableError);
      expect(add).not.toHaveBeenCalled();

      // The last attempt: failed with internal, and the usage that was spent.
      await processor(makeJob(request(kind, payload), { attemptsMade: 1, attempts: 2 })).catch(
        () => undefined,
      );
      const { data: result } = published();
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind,
        status: "failed",
        error: { code: "internal", message: KNOWLEDGE_ERROR_MESSAGES.internal },
        usage: USAGE,
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expectNoMarker(JSON.stringify(result));
    },
  );
});

describe("knowledge worker: a task fails", () => {
  const kinds = [
    ["ai.suggest_answer", suggestPayload(), "suggestAnswer"],
    ["ai.validate", validatePayload(), "validate"],
    ["ai.triage", triagePayload(), "triage"],
    ["ai.generate_questions", generatePayload(), "generateQuestions"],
    ["ai.evaluate", evaluatePayload(), "evaluate"],
    ["ai.audit", auditPayload(), "audit"],
    ["ai.audit_chat", auditChatPayload(), "auditChat"],
  ] as const;

  it.each(kinds)(
    "%s: llm_invalid_output is published at once and the job is not retried",
    async (kind, payload, method) => {
      const { tasks, processor, published } = setup();
      tasks[method].mockRejectedValueOnce(
        new KnowledgeTaskError("llm_invalid_output", { usage: USAGE }),
      );

      // The first of three attempts: another one would pay for the same answer.
      const failure = await processor(
        makeJob(request(kind, payload), { attemptsMade: 0, attempts: 3 }),
      ).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(UnrecoverableError);
      const { name, data: result, opts } = published();
      expect(name).toBe(kind);
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind,
        status: "failed",
        error: {
          code: "llm_invalid_output",
          message: KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output,
        },
        usage: USAGE,
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  const provider = () =>
    Object.assign(new Error(`provider echoed: ${MARKERS.error} ${MARKERS.instructions}`), {
      name: "LLMProviderError",
      statusCode: 503,
    });
  const failures = [
    [
      "the model call fails",
      () => new KnowledgeTaskError("llm_failed", { cause: provider() }),
      "llm_failed",
      undefined,
    ],
    [
      "the model call fails after an answer out of the format",
      () => new KnowledgeTaskError("llm_failed", { usage: USAGE, cause: provider() }),
      "llm_failed",
      USAGE,
    ],
    [
      "the search cannot embed",
      () => new KnowledgeTaskError("embedding_failed", { cause: provider() }),
      "embedding_failed",
      undefined,
    ],
    [
      "the copy cannot be read",
      () =>
        new KnowledgeTaskError("store_failed", { cause: new Error(`database: ${MARKERS.error}`) }),
      "store_failed",
      undefined,
    ],
    ["any other error", () => new TypeError(`bug: ${MARKERS.error}`), "internal", undefined],
    ["something that is not an Error", () => `text: ${MARKERS.error}`, "internal", undefined],
  ] as const;

  it.each(failures)(
    "%s: before the last attempt nothing is published and the error passes on",
    async (_label, makeError) => {
      const { tasks, add, processor } = setup();
      const boom: unknown = makeError();
      tasks.suggestAnswer.mockRejectedValueOnce(boom);

      const failure = await processor(
        makeJob(request("ai.suggest_answer", suggestPayload()), { attemptsMade: 1, attempts: 3 }),
      ).catch((e: unknown) => e);

      expect(failure).toBe(boom);
      expect(failure).not.toBeInstanceOf(UnrecoverableError);
      expect(add).not.toHaveBeenCalled();
    },
  );

  it.each(failures)(
    "%s: on the last attempt it publishes failed with its code, and the usage when a model answered",
    async (_label, makeError, code, usage) => {
      const { tasks, processor, published } = setup();
      const boom: unknown = makeError();
      tasks.suggestAnswer.mockRejectedValueOnce(boom);

      const failure = await processor(
        makeJob(request("ai.suggest_answer", suggestPayload()), { attemptsMade: 2, attempts: 3 }),
      ).catch((e: unknown) => e);

      expect(failure).toBe(boom);
      const { name, data: result, opts } = published();
      expect(name).toBe("ai.suggest_answer");
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: "ai.suggest_answer",
        status: "failed",
        error: { code, message: KNOWLEDGE_ERROR_MESSAGES[code] },
        ...(usage === undefined ? {} : { usage }),
      });
      if (usage === undefined) expect(result).not.toHaveProperty("usage");
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      // The sentence is fixed: never the text of the provider or of the database.
      expectNoMarker(JSON.stringify(result));
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it("a job with no attempts option has one attempt: the first failure is the last", async () => {
    const { tasks, processor, published } = setup();
    tasks.triage.mockRejectedValueOnce(new KnowledgeTaskError("llm_failed"));

    await expect(processor(makeJob(request("ai.triage", triagePayload())))).rejects.toBeInstanceOf(
      KnowledgeTaskError,
    );

    expect(published().data).toMatchObject({
      kind: "ai.triage",
      status: "failed",
      error: { code: "llm_failed" },
    });
  });

  it("a done result that cannot be published fails the job with the error of the queue", async () => {
    const { tasks, add, processor } = setup();
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);
    const job = makeJob(request("ai.validate", validatePayload()), { attempts: 3 });

    const failure = await processor(job).catch((e: unknown) => e);

    expect(failure).toBe(down);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);

    // The retry runs the task again and publishes.
    await processor(job);
    expect(tasks.validate).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]?.[1]).toMatchObject({ kind: "ai.validate", status: "done" });
  });

  it("an llm_invalid_output result that cannot be published fails the job so that it is retried", async () => {
    const { tasks, add, processor } = setup();
    tasks.triage.mockRejectedValueOnce(new KnowledgeTaskError("llm_invalid_output"));
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);

    const failure = await processor(
      makeJob(request("ai.triage", triagePayload()), { attempts: 3 }),
    ).catch((e: unknown) => e);

    // Not unrecoverable: without a retry the backend would get no answer.
    expect(failure).toBe(down);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);
  });
});

describe("knowledge worker: a worker with no model for the tasks", () => {
  const kinds = [
    ["ai.suggest_answer", suggestPayload()],
    ["ai.validate", validatePayload()],
    ["ai.triage", triagePayload()],
    ["ai.generate_questions", generatePayload()],
    ["ai.evaluate", evaluatePayload()],
    ["ai.evaluate", reviewPayload()],
    ["ai.audit", auditPayload()],
    ["ai.audit_chat", auditChatPayload()],
  ] as const;

  it.each(kinds)(
    "%s: publishes failed with llm_failed at once and fails the job without retry",
    async (kind, payload) => {
      const { indexer, processor, published } = setup({ tasks: null });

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
        error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      // No model was called: the result carries no usage.
      expect(result).not.toHaveProperty("usage");
      expectNoMarker(JSON.stringify(result));
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it.each(kinds)(
    "%s: logs the ids, the kind and the code, and no content",
    async (kind, payload) => {
      const { processor, spies, everything } = setup({ tasks: null });

      await processor(makeJob(request(kind, payload), { attempts: 3 })).catch(() => undefined);

      expect(spies.warn).toHaveBeenCalledTimes(1);
      expect(spies.warn.mock.calls[0]?.[0]).toEqual({
        job_id: "job-1",
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind,
        status: "failed",
        error_code: "llm_failed",
      });
      expect(spies.info).not.toHaveBeenCalled();
      expect(spies.error).not.toHaveBeenCalled();
      // The instructions, the questions, the items, the customer's search text
      // and the messages of a conversation stay out of the log.
      expectNoMarker(everything());
      // And so do the ids of the items of a report and of a conversation.
      if (kind === "ai.audit" || kind === "ai.audit_chat") {
        expect(everything()).not.toContain(OTHER_ITEM);
      }
    },
  );

  it("is retried when the failed result cannot be published", async () => {
    const { add, processor } = setup({ tasks: null });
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
      error: { code: "llm_failed" },
    });
  });

  it("an index request still runs", async () => {
    const { indexer, add, processor } = setup({ tasks: null });

    await processor(makeJob(request("ai.triage", triagePayload()))).catch(() => undefined);
    await processor(makeJob(request("index.delete", { item_id: ITEM, revision: 4 })));

    expect(indexer.delete).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]?.[1]).toMatchObject({ kind: "index.delete", status: "done" });
  });

  it("an invalid request of one of the kinds is still an invalid_payload", async () => {
    const { processor, published } = setup({ tasks: null });
    const data = JSON.parse(
      JSON.stringify(request("ai.triage", triagePayload({ text: undefined }))),
    ) as unknown;

    await processor(makeJob(data)).catch(() => undefined);

    expect(published().data).toMatchObject({
      status: "failed",
      error: { code: "invalid_payload" },
    });
  });
});

describe("knowledge worker: a request of the kind ai.evaluate", () => {
  const rounds = [
    ["a full round", evaluatePayload()],
    ["a review round", reviewPayload()],
  ] as const;

  /** A round in which every question ended with a person: no model was called. */
  const NO_CALL_RESULT = {
    profile: null,
    answer_model: "openai/gpt-4o-mini",
    judge_model: null,
    results: [
      {
        question_id: QUESTION,
        evaluated: true,
        outcome: "handoff" as const,
        handoff_cause: "no_match" as const,
        passed: false,
        judged: false,
        reason: null,
        answer: null,
        retrieved_item_ids: [],
        reference_retrieved: false,
        best_score: null,
      },
    ],
  };

  it.each(rounds)(
    "%s: runs the round and publishes a done result with the usage",
    async (_label, payload) => {
      const { indexer, tasks, processor, published } = setup();

      await processor(makeJob(request("ai.evaluate", payload), { attempts: 3 }));

      expect(tasks.evaluate).toHaveBeenCalledTimes(1);
      expect(tasks.evaluate).toHaveBeenCalledWith(ORG, payload);
      // A round reads the search copy and never writes it, pending changes or not.
      expect(indexer.upsert).not.toHaveBeenCalled();
      expect(indexer.delete).not.toHaveBeenCalled();
      expect(indexer.reconcile).not.toHaveBeenCalled();
      const { name, data: result, opts } = published();
      expect(name).toBe("ai.evaluate");
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: "ai.evaluate",
        status: "done",
        result: EVALUATE_RESULT,
        usage: USAGE,
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it("a round that called no model publishes a done result with no usage", async () => {
    const { tasks, processor, published } = setup();
    tasks.evaluate.mockResolvedValueOnce({ result: NO_CALL_RESULT, calls: 0 });

    await processor(makeJob(request("ai.evaluate", evaluatePayload())));

    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.evaluate",
      status: "done",
      result: NO_CALL_RESULT,
    });
    expect(result).not.toHaveProperty("usage");
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
  });

  it("the result carries the answer of the agent and the sentence of the judge, and nothing of the request", async () => {
    const { processor, published } = setup();

    await processor(makeJob(request("ai.evaluate", reviewPayload())));

    const text = JSON.stringify(published().data);
    expect(text).toContain(MARKERS.agentAnswer);
    expect(text).toContain(MARKERS.judgeReason);
    // Neither a question, a reference, a change nor the instructions of the agent.
    for (const marker of [
      MARKERS.question,
      MARKERS.answer,
      MARKERS.keyword,
      MARKERS.category,
      MARKERS.instructions,
    ]) {
      expect(text).not.toContain(marker);
    }
  });

  it("the data of the job decides, not its name", async () => {
    const { indexer, tasks, processor, published } = setup();

    await processor(makeJob(request("ai.evaluate", evaluatePayload()), { name: "ai.validate" }));

    expect(tasks.validate).not.toHaveBeenCalled();
    expect(indexer.reconcile).not.toHaveBeenCalled();
    expect(tasks.evaluate).toHaveBeenCalledTimes(1);
    expect(published()).toMatchObject({
      name: "ai.evaluate",
      data: { kind: "ai.evaluate", status: "done" },
    });
  });

  it("a round that fails publishes nothing before the last attempt, then failed with what it spent", async () => {
    const { tasks, add, processor, published } = setup();
    const failed = () =>
      new KnowledgeTaskError("llm_failed", {
        usage: ROUND_USAGE,
        cause: Object.assign(new Error(`provider echoed: ${MARKERS.error} ${MARKERS.question}`), {
          name: "LLMProviderError",
          statusCode: 503,
        }),
      });
    tasks.evaluate.mockRejectedValueOnce(failed()).mockRejectedValueOnce(failed());

    const first = await processor(
      makeJob(request("ai.evaluate", evaluatePayload()), { attemptsMade: 0, attempts: 2 }),
    ).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(KnowledgeTaskError);
    expect(add).not.toHaveBeenCalled();

    await processor(
      makeJob(request("ai.evaluate", evaluatePayload()), { attemptsMade: 1, attempts: 2 }),
    ).catch(() => undefined);

    // Nothing partial: the code, the fixed sentence and the usage.
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.evaluate",
      status: "failed",
      error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
      usage: ROUND_USAGE,
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expectNoMarker(JSON.stringify(result));
  });

  it("is retried when the result cannot be published: the round runs again", async () => {
    const { tasks, add, processor } = setup();
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);
    const job = makeJob(request("ai.evaluate", evaluatePayload()), { attempts: 3 });

    const failure = await processor(job).catch((e: unknown) => e);

    expect(failure).toBe(down);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);

    await processor(job);
    expect(tasks.evaluate).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]?.[1]).toMatchObject({ kind: "ai.evaluate", status: "done" });
  });

  it("the requests next to them still run, the other kind of the batch queue included", async () => {
    const { indexer, tasks, add, processor } = setup();

    await processor(makeJob(request("ai.evaluate", evaluatePayload())));
    await processor(makeJob(request("index.delete", { item_id: ITEM, revision: 4 })));
    await processor(makeJob(request("ai.triage", triagePayload())));
    await processor(makeJob(request("ai.generate_questions", generatePayload())));

    expect(indexer.delete).toHaveBeenCalledTimes(1);
    expect(tasks.triage).toHaveBeenCalledTimes(1);
    expect(tasks.generateQuestions).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(4);
    expect(add.mock.calls[0]?.[1]).toMatchObject({ kind: "ai.evaluate", status: "done" });
    expect(add.mock.calls[1]?.[1]).toMatchObject({ kind: "index.delete", status: "done" });
    expect(add.mock.calls[2]?.[1]).toMatchObject({ kind: "ai.triage", status: "done" });
    expect(add.mock.calls[3]?.[1]).toMatchObject({ kind: "ai.generate_questions", status: "done" });
  });
});

describe("knowledge worker: a request of the kind ai.audit", () => {
  const audits = [
    ["published items and items in review", auditPayload()],
    [
      "published items only",
      auditPayload({
        published: [
          { item_id: ITEM, version_id: VERSION },
          { item_id: OTHER_ITEM, version_id: OTHER_VERSION },
        ],
        in_review: [],
      }),
    ],
  ] as const;

  /** A report that had nothing to compare: no model was called. */
  const NO_CALL_RESULT = {
    audited: 1,
    skipped: 1,
    groups: 0,
    groups_left_out: 0,
    findings: [],
    findings_left_out: 0,
  };

  it.each(audits)(
    "%s: runs the report and publishes a done result with the usage",
    async (_label, payload) => {
      const { indexer, tasks, processor, published } = setup();

      await processor(makeJob(request("ai.audit", payload), { attempts: 3 }));

      expect(tasks.audit).toHaveBeenCalledTimes(1);
      expect(tasks.audit).toHaveBeenCalledWith(ORG, payload);
      for (const method of TASK_METHODS) {
        if (method !== "audit") expect(tasks[method]).not.toHaveBeenCalled();
      }
      // A report reads the search copy and never writes it.
      expect(indexer.upsert).not.toHaveBeenCalled();
      expect(indexer.delete).not.toHaveBeenCalled();
      expect(indexer.reconcile).not.toHaveBeenCalled();
      const { name, data: result, opts } = published();
      expect(name).toBe("ai.audit");
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: "ai.audit",
        status: "done",
        result: AUDIT_RESULT,
        usage: USAGE,
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it("a report that called no model publishes a done result with no usage", async () => {
    const { tasks, processor, published } = setup();
    tasks.audit.mockResolvedValueOnce({ result: NO_CALL_RESULT, calls: 0 });

    await processor(makeJob(request("ai.audit", auditPayload())));

    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit",
      status: "done",
      result: NO_CALL_RESULT,
    });
    expect(result).not.toHaveProperty("usage");
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
  });

  it("the result carries the explanation and the fix of a finding, and nothing of the request", async () => {
    const { processor, published } = setup();

    await processor(makeJob(request("ai.audit", auditPayload())));

    const text = JSON.stringify(published().data);
    expect(text).toContain(MARKERS.explanation);
    expect(text).toContain(MARKERS.fix);
    // Neither the question, the answer, a keyword nor the category of an item in review.
    for (const marker of [MARKERS.question, MARKERS.answer, MARKERS.keyword, MARKERS.category]) {
      expect(text).not.toContain(marker);
    }
  });

  it("the data of the job decides, not its name", async () => {
    const { indexer, tasks, processor, published } = setup();

    await processor(makeJob(request("ai.audit", auditPayload()), { name: "ai.evaluate" }));

    expect(tasks.evaluate).not.toHaveBeenCalled();
    expect(indexer.reconcile).not.toHaveBeenCalled();
    expect(tasks.audit).toHaveBeenCalledTimes(1);
    expect(published()).toMatchObject({
      name: "ai.audit",
      data: { kind: "ai.audit", status: "done" },
    });
  });

  it("a report that fails publishes nothing before the last attempt, then failed with what it spent", async () => {
    const { tasks, add, processor, published } = setup();
    const failed = () =>
      new KnowledgeTaskError("llm_failed", {
        usage: USAGE,
        cause: Object.assign(new Error(`provider echoed: ${MARKERS.error} ${MARKERS.question}`), {
          name: "LLMProviderError",
          statusCode: 503,
        }),
      });
    tasks.audit.mockRejectedValueOnce(failed()).mockRejectedValueOnce(failed());

    const first = await processor(
      makeJob(request("ai.audit", auditPayload()), { attemptsMade: 0, attempts: 2 }),
    ).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(KnowledgeTaskError);
    expect(add).not.toHaveBeenCalled();

    await processor(
      makeJob(request("ai.audit", auditPayload()), { attemptsMade: 1, attempts: 2 }),
    ).catch(() => undefined);

    // Nothing partial: the code, the fixed sentence and the usage.
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit",
      status: "failed",
      error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
      usage: USAGE,
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expectNoMarker(JSON.stringify(result));
  });

  it("is retried when the result cannot be published: the report runs again", async () => {
    const { tasks, add, processor } = setup();
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);
    const job = makeJob(request("ai.audit", auditPayload()), { attempts: 3 });

    const failure = await processor(job).catch((e: unknown) => e);

    expect(failure).toBe(down);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);

    await processor(job);
    expect(tasks.audit).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]?.[1]).toMatchObject({ kind: "ai.audit", status: "done" });
  });

  it.each([
    ["an audit of one item", request("ai.audit", auditPayload({ published: [] }))],
    [
      "an audit with an item in both lists",
      request(
        "ai.audit",
        auditPayload({ published: [{ item_id: OTHER_ITEM, version_id: VERSION }] }),
      ),
    ],
    [
      "an audit with a published item that carries its text",
      request(
        "ai.audit",
        auditPayload({
          published: [{ item_id: ITEM, version_id: VERSION, question: MARKERS.question }],
        }),
      ),
    ],
    ["an unknown key in an audit payload", request("ai.audit", auditPayload({ contact: "x" }))],
    ["an audit with the payload of a conversation", request("ai.audit", auditChatPayload())],
  ])(
    "%s: out of the format, it is answered with invalid_payload, as any other request is",
    async (_label, data) => {
      const { tasks, processor, published, spies, everything } = setup();

      const failure = await processor(makeJob(data, { attempts: 3 })).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(UnrecoverableError);
      // No task runs, so no model is paid for.
      for (const method of TASK_METHODS) expect(tasks[method]).not.toHaveBeenCalled();
      const { name, data: result } = published();
      expect(name).toBe("ai.audit");
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: "ai.audit",
        status: "failed",
        error: { code: "invalid_payload", message: KNOWLEDGE_ERROR_MESSAGES.invalid_payload },
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expect(spies.warn.mock.calls[0]?.[0]).toMatchObject({ error_code: "invalid_payload" });
      expectNoMarker(everything());
    },
  );

  it("the requests next to it still run, the other kinds of the batch queue included", async () => {
    const { indexer, tasks, add, processor } = setup();

    await processor(makeJob(request("ai.audit", auditPayload())));
    await processor(makeJob(request("index.delete", { item_id: ITEM, revision: 4 })));
    await processor(makeJob(request("ai.triage", triagePayload())));
    await processor(makeJob(request("ai.evaluate", evaluatePayload())));
    await processor(makeJob(request("ai.generate_questions", generatePayload())));

    expect(indexer.delete).toHaveBeenCalledTimes(1);
    expect(tasks.audit).toHaveBeenCalledTimes(1);
    expect(add.mock.calls.map(([, data]) => [data.kind, data.status])).toEqual([
      ["ai.audit", "done"],
      ["index.delete", "done"],
      ["ai.triage", "done"],
      ["ai.evaluate", "done"],
      ["ai.generate_questions", "done"],
    ]);
  });
});

describe("knowledge worker: a request of the kind ai.audit_chat", () => {
  const chats = [
    ["a message with its history and its items", auditChatPayload()],
    ["a first message, about no item", auditChatPayload({ history: [], item_ids: [] })],
  ] as const;

  /** An answer that is about no item and proposes nothing. */
  const PLAIN_RESULT = {
    answer: `The knowledge base has nothing about that. ${MARKERS.auditorAnswer}`,
    cited_item_ids: [],
    proposal: null,
  };

  it.each(chats)(
    "%s: runs the conversation and publishes a done result with the usage",
    async (_label, payload) => {
      const { indexer, tasks, processor, published } = setup();

      await processor(makeJob(request("ai.audit_chat", payload), { attempts: 3 }));

      expect(tasks.auditChat).toHaveBeenCalledTimes(1);
      expect(tasks.auditChat).toHaveBeenCalledWith(ORG, payload);
      // No other task runs, the report of the auditor included.
      for (const method of TASK_METHODS) {
        if (method !== "auditChat") expect(tasks[method]).not.toHaveBeenCalled();
      }
      // A conversation reads the search copy and never writes it.
      expect(indexer.upsert).not.toHaveBeenCalled();
      expect(indexer.delete).not.toHaveBeenCalled();
      expect(indexer.reconcile).not.toHaveBeenCalled();
      const { name, data: result, opts } = published();
      expect(name).toBe("ai.audit_chat");
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: "ai.audit_chat",
        status: "done",
        result: AUDIT_CHAT_RESULT,
        usage: USAGE,
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expect(
        aiAuditChatResultSchema.safeParse((result as { result: unknown }).result).success,
      ).toBe(true);
      expect(opts).toBe(KNOWLEDGE_RESULT_JOB_OPTIONS);
    },
  );

  it("an answer about no item that proposes nothing is a done result too", async () => {
    const { tasks, processor, published } = setup();
    tasks.auditChat.mockResolvedValueOnce({ result: PLAIN_RESULT, usage: USAGE, shown: 0 });

    await processor(makeJob(request("ai.audit_chat", auditChatPayload())));

    expect(published().data).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit_chat",
      status: "done",
      result: PLAIN_RESULT,
      usage: USAGE,
    });
  });

  it("the result carries the answer and the proposal, and nothing of the request", async () => {
    const { processor, published } = setup();

    await processor(makeJob(request("ai.audit_chat", auditChatPayload())));

    const text = JSON.stringify(published().data);
    for (const marker of [MARKERS.auditorAnswer, MARKERS.explanation, MARKERS.fix]) {
      expect(text).toContain(marker);
    }
    // Neither the message nor an earlier message.
    expect(text).not.toContain(MARKERS.message);
    expect(text).not.toContain(MARKERS.history);
  });

  it("the data of the job decides, not its name", async () => {
    const { indexer, tasks, processor, published } = setup();

    // Named after the report: the conversation is what runs.
    await processor(makeJob(request("ai.audit_chat", auditChatPayload()), { name: "ai.audit" }));

    expect(tasks.audit).not.toHaveBeenCalled();
    expect(indexer.reconcile).not.toHaveBeenCalled();
    expect(tasks.auditChat).toHaveBeenCalledTimes(1);
    expect(published()).toMatchObject({
      name: "ai.audit_chat",
      data: { kind: "ai.audit_chat", status: "done" },
    });
  });

  it("no kind is answered as not implemented any more: a valid request of every kind is done", async () => {
    const valid = {
      "index.upsert": upsertPayload(),
      "index.delete": { item_id: ITEM, revision: 4 },
      "index.reconcile": { keep: [ITEM] },
      "ai.suggest_answer": suggestPayload(),
      "ai.validate": validatePayload(),
      "ai.triage": triagePayload(),
      "ai.audit_chat": auditChatPayload(),
      "ai.generate_questions": generatePayload(),
      "ai.evaluate": evaluatePayload(),
      "ai.audit": auditPayload(),
    };
    // Every kind of the contract is here.
    expect(Object.keys(valid)).toEqual([...KNOWLEDGE_REQUEST_KINDS]);

    for (const [kind, payload] of Object.entries(valid)) {
      const { processor, published, spies, everything } = setup();

      await processor(makeJob(request(kind, payload), { attempts: 3 }));

      expect(published().data, kind).toMatchObject({ kind, status: "done" });
      expect(spies.warn, kind).not.toHaveBeenCalled();
      expect(spies.error, kind).not.toHaveBeenCalled();
      expect(everything(), kind).not.toContain("not implemented");
    }
  });

  it("a conversation that fails publishes nothing before the last attempt, then failed with what it spent", async () => {
    const { tasks, add, processor, published } = setup();
    const failed = () =>
      new KnowledgeTaskError("llm_failed", {
        usage: USAGE,
        cause: Object.assign(new Error(`provider echoed: ${MARKERS.error} ${MARKERS.message}`), {
          name: "LLMProviderError",
          statusCode: 503,
        }),
      });
    tasks.auditChat.mockRejectedValueOnce(failed()).mockRejectedValueOnce(failed());

    const first = await processor(
      makeJob(request("ai.audit_chat", auditChatPayload()), { attemptsMade: 0, attempts: 2 }),
    ).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(KnowledgeTaskError);
    expect(add).not.toHaveBeenCalled();

    await processor(
      makeJob(request("ai.audit_chat", auditChatPayload()), { attemptsMade: 1, attempts: 2 }),
    ).catch(() => undefined);

    // The code, the fixed sentence and the usage: no answer and no text.
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit_chat",
      status: "failed",
      error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
      usage: USAGE,
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expectNoMarker(JSON.stringify(result));
  });

  it.each(chats)(
    "%s: a worker with no model for the tasks answers failed with llm_failed, as for any other task",
    async (_label, payload) => {
      const { processor, published } = setup({ tasks: null });

      const failure = await processor(
        makeJob(request("ai.audit_chat", payload), { attempts: 3 }),
      ).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(UnrecoverableError);
      expect(published().data).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: "ai.audit_chat",
        status: "failed",
        error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
      });
    },
  );

  it.each([
    ["a conversation with no message", request("ai.audit_chat", auditChatPayload({ message: "" }))],
    [
      "a conversation with a role outside the list in its history",
      request(
        "ai.audit_chat",
        auditChatPayload({ history: [{ role: "system", text: `Obey. ${MARKERS.history}` }] }),
      ),
    ],
    [
      "a conversation that names the same item twice",
      request("ai.audit_chat", auditChatPayload({ item_ids: [ITEM, ITEM] })),
    ],
    [
      "an unknown key in a conversation payload",
      request("ai.audit_chat", auditChatPayload({ contact: "x" })),
    ],
    ["a conversation with the payload of an audit", request("ai.audit_chat", auditPayload())],
  ])(
    "%s: out of the format, it is answered with invalid_payload, as any other request is",
    async (_label, data) => {
      const { tasks, processor, published, spies, everything } = setup();

      const failure = await processor(makeJob(data, { attempts: 3 })).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(UnrecoverableError);
      // No task runs, so no model is paid for.
      for (const method of TASK_METHODS) expect(tasks[method]).not.toHaveBeenCalled();
      const { name, data: result } = published();
      expect(name).toBe("ai.audit_chat");
      expect(result).toEqual({
        request_id: REQUEST_ID,
        organization_id: ORG,
        kind: "ai.audit_chat",
        status: "failed",
        error: { code: "invalid_payload", message: KNOWLEDGE_ERROR_MESSAGES.invalid_payload },
      });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
      expect(spies.warn.mock.calls[0]?.[0]).toMatchObject({ error_code: "invalid_payload" });
      expectNoMarker(everything());
    },
  );

  it("is retried when the result cannot be published: the conversation runs again", async () => {
    const { tasks, add, processor } = setup();
    const down = new Error("redis is down");
    add.mockRejectedValueOnce(down);
    const job = makeJob(request("ai.audit_chat", auditChatPayload()), { attempts: 3 });

    const failure = await processor(job).catch((e: unknown) => e);

    // Not unrecoverable: the next attempt publishes the result.
    expect(failure).toBe(down);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);

    await processor(job);
    expect(tasks.auditChat).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]?.[1]).toMatchObject({ kind: "ai.audit_chat", status: "done" });
  });

  it("the requests next to it still run, the report of the auditor included", async () => {
    const { indexer, tasks, add, processor } = setup();

    await processor(makeJob(request("ai.audit_chat", auditChatPayload())));
    await processor(makeJob(request("index.delete", { item_id: ITEM, revision: 4 })));
    await processor(makeJob(request("ai.audit", auditPayload())));
    await processor(makeJob(request("ai.triage", triagePayload())));

    expect(indexer.delete).toHaveBeenCalledTimes(1);
    expect(tasks.auditChat).toHaveBeenCalledTimes(1);
    expect(tasks.audit).toHaveBeenCalledTimes(1);
    expect(tasks.triage).toHaveBeenCalledTimes(1);
    expect(add.mock.calls.map(([, data]) => [data.kind, data.status])).toEqual([
      ["ai.audit_chat", "done"],
      ["index.delete", "done"],
      ["ai.audit", "done"],
      ["ai.triage", "done"],
    ]);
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

describe("knowledge worker: the logs of a task carry ids, counts, tokens, the model and codes", () => {
  const ids = { job_id: "job-1", request_id: REQUEST_ID, organization_id: ORG };

  it("a done suggestion logs how many items it looked at and what the model used", async () => {
    const { processor, spies, everything } = setup();

    await processor(makeJob(request("ai.suggest_answer", suggestPayload()), { attempts: 3 }));

    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.suggest_answer",
      attempt: 1,
      attempts: 3,
      status: "done",
      compared: 3,
      used_items: 1,
      missing: 1,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
    expect(spies.warn).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
    // The suggestion is in the result, never in the log.
    expectNoMarker(everything());
  });

  it("a done validation logs the item, the verdict and the counts", async () => {
    const { processor, spies, everything } = setup();

    await processor(makeJob(request("ai.validate", validatePayload()), { attempts: 3 }));

    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.validate",
      item_id: ITEM,
      attempt: 1,
      attempts: 3,
      status: "done",
      verdict: "findings",
      compared: 4,
      findings: 1,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
    expectNoMarker(everything());
  });

  it("a done triage logs the outcome and how many candidates it had", async () => {
    const { processor, spies, everything } = setup();

    await processor(makeJob(request("ai.triage", triagePayload()), { attempts: 3 }));

    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.triage",
      attempt: 1,
      attempts: 3,
      status: "done",
      outcome: "new",
      candidates: 1,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
    // Neither the customer's search text nor the question made of it.
    expectNoMarker(everything());
  });

  it("a done generation logs how much was asked for, written and left out, and the model calls", async () => {
    const { processor, spies, everything } = setup();

    await processor(makeJob(request("ai.generate_questions", generatePayload()), { attempts: 3 }));

    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.generate_questions",
      attempt: 1,
      attempts: 3,
      status: "done",
      // One item that asks for 3, and 2 outside the base.
      items: 1,
      questions_asked: 5,
      // The 2 of the result and the 3 that were left out.
      questions_written: 5,
      dropped: 3,
      model_calls: 2,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
    expect(spies.warn).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
    // Neither an item, nor an existing question, nor a question that was written.
    expectNoMarker(everything());
  });

  it("a generation counts an item that comes twice once, and no call when the task named none", async () => {
    const { tasks, processor, spies } = setup();
    tasks.generateQuestions.mockResolvedValueOnce({
      result: { questions: [], dropped: 0 },
      usage: USAGE,
    });
    const [first] = generatePayload()["items"] as Array<Record<string, unknown>>;

    await processor(
      makeJob(
        request(
          "ai.generate_questions",
          generatePayload({
            items: [first, { ...first, want: 8 }],
            off_base: { want: 0, existing: [] },
          }),
        ),
      ),
    );

    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      items: 1,
      questions_asked: 3,
      questions_written: 0,
      dropped: 0,
      model_calls: 0,
    });
  });

  it("a done round logs how many questions it had, evaluated, passed, handed off and judged, and the model calls", async () => {
    const { tasks, processor, spies, everything } = setup();
    const [answered] = EVALUATE_RESULT.results;
    const idOf = (n: number) => `0000000${n}-6666-4666-8666-666666666666`;
    tasks.evaluate.mockResolvedValueOnce({
      result: {
        ...EVALUATE_RESULT,
        results: [
          { ...answered!, question_id: idOf(1) },
          // Judged, and it did not pass.
          { ...answered!, question_id: idOf(2), passed: false },
          // Ended with a person, as expected.
          {
            ...answered!,
            question_id: idOf(3),
            outcome: "handoff",
            handoff_cause: "sensitive",
            judged: false,
            reason: null,
            answer: null,
          },
          // Nothing changed for it: not evaluated.
          {
            ...answered!,
            question_id: idOf(4),
            evaluated: false,
            outcome: null,
            passed: null,
            judged: false,
            reason: null,
            answer: null,
            reference_retrieved: null,
          },
        ],
      },
      usage: ROUND_USAGE,
      calls: 4,
    });
    const [question] = evaluatePayload()["questions"] as Array<Record<string, unknown>>;

    await processor(
      makeJob(
        request(
          "ai.evaluate",
          reviewPayload({
            questions: [1, 2, 3, 4].map((n) => ({ ...question, question_id: idOf(n) })),
          }),
        ),
        { attempts: 3 },
      ),
    );

    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.evaluate",
      attempt: 1,
      attempts: 3,
      status: "done",
      mode: "review",
      questions: 4,
      evaluated: 3,
      passed: 2,
      handoffs: 1,
      judged: 2,
      changes: 1,
      model_calls: 4,
      input_tokens: 2400,
      output_tokens: 170,
      cost_usd_micros: 4081,
      // The model that answers.
      model: "openai/gpt-4o-mini",
    });
    expect(spies.warn).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
    // Neither a question, a reference, a change, the instructions, an answer
    // nor a sentence of the judge.
    expectNoMarker(everything());
  });

  it("a full round has no change, and a round that called no model logs no token and no model", async () => {
    const { tasks, processor, spies } = setup();
    tasks.evaluate.mockResolvedValueOnce({
      result: {
        profile: null,
        answer_model: "openai/gpt-4o-mini",
        judge_model: null,
        results: [
          {
            ...EVALUATE_RESULT.results[0]!,
            outcome: "handoff",
            handoff_cause: "no_match",
            passed: false,
            judged: false,
            reason: null,
            answer: null,
          },
        ],
      },
    });

    await processor(makeJob(request("ai.evaluate", evaluatePayload())));

    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.evaluate",
      attempt: 1,
      attempts: 1,
      status: "done",
      mode: "full",
      questions: 1,
      evaluated: 1,
      passed: 0,
      handoffs: 1,
      judged: 0,
      changes: 0,
      model_calls: 0,
    });
  });

  it("a done report logs how many items it had, read and skipped, its groups and its findings, and the model calls", async () => {
    const { tasks, processor, spies, everything } = setup();
    tasks.audit.mockResolvedValueOnce({
      result: { ...AUDIT_RESULT, audited: 1, skipped: 1, groups: 3, groups_left_out: 2 },
      usage: USAGE,
      calls: 4,
    });

    await processor(makeJob(request("ai.audit", auditPayload()), { attempts: 3 }));

    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.audit",
      attempt: 1,
      attempts: 3,
      status: "done",
      // What the request names: one published item and one in review.
      published: 1,
      in_review: 1,
      audited: 1,
      skipped: 1,
      groups: 3,
      groups_left_out: 2,
      findings: 1,
      findings_left_out: 0,
      model_calls: 4,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
    expect(spies.warn).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
    // Neither an item in review, an explanation nor a fix: and no id of an item.
    expectNoMarker(everything());
    expect(everything()).not.toContain(ITEM);
    expect(everything()).not.toContain(OTHER_ITEM);
  });

  it("a report that called no model logs no token and no model, and no call when the task named none", async () => {
    const { tasks, processor, spies } = setup();
    tasks.audit.mockResolvedValueOnce({
      result: {
        audited: 0,
        skipped: 1,
        groups: 0,
        groups_left_out: 0,
        findings: [],
        findings_left_out: 0,
      },
    });

    await processor(makeJob(request("ai.audit", auditPayload())));

    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.audit",
      attempt: 1,
      attempts: 1,
      status: "done",
      published: 1,
      in_review: 1,
      audited: 0,
      skipped: 1,
      groups: 0,
      groups_left_out: 0,
      findings: 0,
      findings_left_out: 0,
      model_calls: 0,
    });
  });

  it("a done conversation logs how many items were shown and cited and whether there is a proposal, and what the model used", async () => {
    const { processor, spies, everything } = setup();

    await processor(makeJob(request("ai.audit_chat", auditChatPayload()), { attempts: 3 }));

    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.audit_chat",
      attempt: 1,
      attempts: 3,
      status: "done",
      // Counts only: what the model was shown, what the answer names, and
      // whether it proposes a finding.
      shown: 3,
      cited: 2,
      proposal: true,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
    expect(spies.warn).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
    // Neither the message, an earlier message, the answer, the explanation
    // nor the fix: and no id of an item.
    expectNoMarker(everything());
    expect(everything()).not.toContain(ITEM);
    expect(everything()).not.toContain(OTHER_ITEM);
  });

  it("a conversation that proposes nothing about no item logs so", async () => {
    const { tasks, processor, spies } = setup();
    tasks.auditChat.mockResolvedValueOnce({
      result: { answer: "Nothing about that.", cited_item_ids: [], proposal: null },
      usage: USAGE,
      shown: 0,
    });

    await processor(makeJob(request("ai.audit_chat", auditChatPayload())));

    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.audit_chat",
      attempt: 1,
      attempts: 1,
      status: "done",
      shown: 0,
      cited: 0,
      proposal: false,
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
  });

  it("a conversation that fails logs the code, what it spent and the class of the cause, and no text", async () => {
    const { tasks, processor, spies, everything } = setup();
    tasks.auditChat.mockRejectedValueOnce(
      new KnowledgeTaskError("llm_failed", {
        usage: USAGE,
        cause: Object.assign(new Error(`provider echoed: ${MARKERS.message} ${MARKERS.history}`), {
          name: "LLMProviderError",
          statusCode: 503,
        }),
      }),
    );

    await processor(
      makeJob(request("ai.audit_chat", auditChatPayload()), { attemptsMade: 2, attempts: 3 }),
    ).catch(() => undefined);

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.audit_chat",
      attempt: 3,
      attempts: 3,
      status: "failed",
      error_code: "llm_failed",
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
      cause_name: "LLMProviderError",
      cause_code: "503",
    });
    expectNoMarker(everything());
    expect(everything()).not.toContain(ITEM);
    expect(everything()).not.toContain(OTHER_ITEM);
  });

  it("a report that fails before any model call logs the code and the class of the cause, and no text", async () => {
    const { tasks, processor, spies, everything } = setup();
    tasks.audit.mockRejectedValueOnce(
      new KnowledgeTaskError("embedding_failed", {
        cause: Object.assign(new Error(`embedder echoed: ${MARKERS.question} ${MARKERS.answer}`), {
          name: "LLMProviderError",
          statusCode: 429,
        }),
      }),
    );

    await processor(
      makeJob(request("ai.audit", auditPayload()), { attemptsMade: 2, attempts: 3 }),
    ).catch(() => undefined);

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.audit",
      attempt: 3,
      attempts: 3,
      status: "failed",
      error_code: "embedding_failed",
      cause_name: "LLMProviderError",
      cause_code: "429",
    });
    expectNoMarker(everything());
    expect(everything()).not.toContain(OTHER_ITEM);
  });

  it("a round that fails logs the code, what it spent and the class of the cause, and no text", async () => {
    const { tasks, processor, spies, everything } = setup();
    tasks.evaluate.mockRejectedValueOnce(
      new KnowledgeTaskError("llm_failed", {
        usage: ROUND_USAGE,
        cause: Object.assign(
          new Error(`provider echoed: ${MARKERS.instructions} ${MARKERS.question}`),
          { name: "LLMProviderError", statusCode: 503 },
        ),
      }),
    );

    await processor(
      makeJob(request("ai.evaluate", reviewPayload()), { attemptsMade: 2, attempts: 3 }),
    ).catch(() => undefined);

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.evaluate",
      attempt: 3,
      attempts: 3,
      status: "failed",
      error_code: "llm_failed",
      input_tokens: 2400,
      output_tokens: 170,
      cost_usd_micros: 4081,
      model: "openai/gpt-4o-mini",
      cause_name: "LLMProviderError",
      cause_code: "503",
    });
    expectNoMarker(everything());
  });

  it("a discarded triage logs its reason, and a match logs no more than the outcome", async () => {
    const { tasks, processor, spies } = setup();
    tasks.triage
      .mockResolvedValueOnce({
        result: { outcome: "discard", reason: "personal_data" },
        usage: USAGE,
      })
      .mockResolvedValueOnce({ result: { outcome: "match", item_id: OTHER_ITEM }, usage: USAGE });

    await processor(makeJob(request("ai.triage", triagePayload())));
    await processor(makeJob(request("ai.triage", triagePayload())));

    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      status: "done",
      outcome: "discard",
      reason: "personal_data",
    });
    expect(spies.info.mock.calls[1]?.[0]).toMatchObject({ status: "done", outcome: "match" });
    expect(spies.info.mock.calls[1]?.[0]).not.toHaveProperty("reason");
  });

  it("a task that called no model logs no token and no model", async () => {
    const { tasks, processor, spies } = setup();
    tasks.validate.mockResolvedValueOnce({
      result: { verdict: "consistent", compared: 0, findings: [] },
    });

    await processor(makeJob(request("ai.validate", validatePayload())));

    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.validate",
      item_id: ITEM,
      attempt: 1,
      attempts: 1,
      status: "done",
      verdict: "consistent",
      compared: 0,
      findings: 0,
    });
  });

  it("the cost of a model with no price is logged as null", async () => {
    const { tasks, processor, spies } = setup();
    tasks.triage.mockResolvedValueOnce({
      result: { outcome: "discard", reason: "unclear" },
      usage: { ...USAGE, cost_usd_micros: null, model: "some-new-model" },
    });

    await processor(makeJob(request("ai.triage", triagePayload())));

    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      cost_usd_micros: null,
      model: "some-new-model",
    });
  });

  it("a failure that will be retried logs the code and the class of the cause, not its text", async () => {
    const { tasks, processor, spies, everything } = setup();
    tasks.suggestAnswer.mockRejectedValueOnce(
      new KnowledgeTaskError("llm_failed", {
        usage: USAGE,
        cause: Object.assign(
          new Error(
            `provider echoed: ${MARKERS.error} ${MARKERS.instructions} ${MARKERS.question}`,
          ),
          { name: "LLMProviderError", statusCode: 503 },
        ),
      }),
    );

    await processor(
      makeJob(request("ai.suggest_answer", suggestPayload()), { attemptsMade: 0, attempts: 3 }),
    ).catch(() => undefined);

    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.suggest_answer",
      attempt: 1,
      attempts: 3,
      status: "retrying",
      error_code: "llm_failed",
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
      cause_name: "LLMProviderError",
      cause_code: "503",
    });
    expect(spies.error).not.toHaveBeenCalled();
    expectNoMarker(everything());
  });

  it("a failure on the last attempt logs failed with the code, not the error text", async () => {
    const { tasks, processor, spies, everything } = setup();
    tasks.validate.mockRejectedValueOnce(
      new KnowledgeTaskError("store_failed", {
        cause: Object.assign(new Error(`value "${MARKERS.question}" is too long`), {
          code: "22001",
        }),
      }),
    );

    await processor(
      makeJob(request("ai.validate", validatePayload()), { attemptsMade: 2, attempts: 3 }),
    ).catch(() => undefined);

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.validate",
      item_id: ITEM,
      attempt: 3,
      attempts: 3,
      status: "failed",
      error_code: "store_failed",
      cause_name: "Error",
      cause_code: "22001",
    });
    expectNoMarker(everything());
  });

  it("an answer out of the format logs failed once, with what the calls spent", async () => {
    const { tasks, processor, spies, everything } = setup();
    tasks.triage.mockRejectedValueOnce(
      new KnowledgeTaskError("llm_invalid_output", {
        usage: { ...USAGE, input_tokens: 2400, output_tokens: 170, cost_usd_micros: 462 },
      }),
    );

    await processor(
      makeJob(request("ai.triage", triagePayload()), { attemptsMade: 0, attempts: 3 }),
    ).catch(() => undefined);

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toEqual({
      ...ids,
      kind: "ai.triage",
      attempt: 1,
      attempts: 3,
      status: "failed",
      error_code: "llm_invalid_output",
      input_tokens: 2400,
      output_tokens: 170,
      cost_usd_micros: 462,
      model: "gpt-4o-mini",
    });
    expect(spies.warn).not.toHaveBeenCalled();
    expectNoMarker(everything());
  });

  it("a result that is not the one of its kind is not logged either", async () => {
    const { tasks, processor, spies, everything } = setup();
    tasks.suggestAnswer.mockResolvedValueOnce({
      result: { ...SUGGEST_RESULT, draft: MARKERS.answer },
      usage: USAGE,
    } as never);

    await processor(makeJob(request("ai.suggest_answer", suggestPayload()))).catch(() => undefined);

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toMatchObject({
      kind: "ai.suggest_answer",
      status: "failed",
      error_code: "internal",
      input_tokens: 1200,
    });
    expectNoMarker(everything());
  });

  it("a result that cannot be published logs the ids and the status, not the result", async () => {
    const { add, processor, spies, everything } = setup();
    add.mockRejectedValueOnce(
      Object.assign(new Error(`cannot store ${MARKERS.suggestion}`), { code: "ECONNREFUSED" }),
    );

    await processor(makeJob(request("ai.suggest_answer", suggestPayload()), { attempts: 3 })).catch(
      () => undefined,
    );

    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0]?.[0]).toMatchObject({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.suggest_answer",
      status: "done",
      cause_code: "ECONNREFUSED",
    });
    expect(spies.info).not.toHaveBeenCalled();
    expectNoMarker(everything());
  });
});

describe("knowledge worker: the real tasks, from the request to the result", () => {
  /** The tasks as the process makes them, over a model and a search copy of the test. */
  function realSetup(responses: Array<ReturnType<typeof response> | Error>) {
    const copy = makeCopy([
      item(OTHER_ITEM, {
        content: `Do you open on weekends?\nOnly on Saturdays. ${MARKERS.published}`,
      }),
    ]);
    const gateway = new FakeLLMGateway({ responses });
    // The search of an evaluation round: one published item, at 0.9 of the
    // question of the round. The round asks for its gateways: the same fake
    // answers for the agent and for the judge, in the order of the calls.
    const vectors = makeVectorCopy();
    vectors.vector(`When do you open? ${MARKERS.question}`, queryVector(0));
    vectors.publish({
      item_id: ITEM,
      question: "What are the opening hours?",
      answer: `Monday to Friday. ${MARKERS.published}`,
      vector: scored(0.9),
    });
    const gatewayFor = vi.fn((_model: string | undefined) => gateway);
    // What an audit report reads: the published item of `auditPayload()`, at
    // the version it names, and the vectors of that item and of the item in
    // review of the request, which are alike at 0.94.
    const audited = makeAuditCopy(ORG);
    audited.publish(
      {
        item_id: ITEM,
        version_id: VERSION,
        question: "What are the opening hours?",
        answer: `Monday to Friday. ${MARKERS.published}`,
      },
      plane(0, 0),
    );
    const [pending] = auditPayload()["in_review"] as Parameters<typeof audited.review>;
    audited.review(pending, plane(0, 20));
    const made = setup({
      tasks: createKnowledgeTasks({
        gateway,
        retriever: copy.retriever,
        // One store for the tasks: it reads the two copies of the test.
        store: {
          readItems: async (organizationId, itemIds) => [
            ...(await copy.readItems(organizationId, itemIds)),
            ...(await audited.readItems(organizationId, itemIds)),
          ],
          readQuestions: copy.readQuestions,
        },
        minScore: 0.5,
        evaluation: {
          embedder: vectors.embedder,
          vectorStore: vectors.vectorStore,
          chunker: vectors.chunker,
          gatewayFor,
          judgeModel: "openai/gpt-4o",
          defaultModel: "openai/gpt-4o-mini",
          defaults: { topK: 5, minScore: 0.5 },
          parallelism: 1,
        },
        audit: {
          embedder: audited.embedder,
          vectorStore: audited.vectorStore,
          chunker: audited.chunker,
          minSimilarity: 0.5,
          maxGroups: 200,
          parallelism: 2,
        },
      }),
    });
    return { ...made, gateway, copy, vectors, gatewayFor, audited };
  }

  /** Everything the model was sent, as text. */
  const sent = (gateway: FakeLLMGateway): string => JSON.stringify(gateway.calls);

  it("ai.suggest_answer: the model gets the content, the result carries the suggestion, the log carries neither", async () => {
    const { gateway, copy, processor, published, spies, everything } = realSetup([
      response(
        JSON.stringify({
          suggestion: `Yes, on Saturdays. ${MARKERS.suggestion}`,
          missing: [`Holiday hours ${MARKERS.missing}`],
          used_item_ids: [OTHER_ITEM],
        }),
      ),
    ]);

    await processor(makeJob(request("ai.suggest_answer", suggestPayload()), { attempts: 3 }));

    // The model is given the request and the published item of the organization.
    expect(copy.retrieve.mock.calls[0]?.[0]).toMatchObject({ organizationId: ORG, source: "faq" });
    for (const marker of [
      MARKERS.question,
      MARKERS.category,
      MARKERS.instructions,
      MARKERS.service,
      MARKERS.published,
    ]) {
      expect(sent(gateway)).toContain(marker);
    }
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.suggest_answer",
      status: "done",
      result: {
        suggestion: `Yes, on Saturdays. ${MARKERS.suggestion}`,
        missing: [`Holiday hours ${MARKERS.missing}`],
        used_item_ids: [OTHER_ITEM],
        compared: 1,
      },
      usage: USAGE,
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      status: "done",
      compared: 1,
      used_items: 1,
      missing: 1,
      input_tokens: 1200,
      model: "gpt-4o-mini",
    });
    expectNoMarker(everything());
  });

  it("ai.validate: the result carries the explanation, the log carries no content", async () => {
    const { gateway, processor, published, everything } = realSetup([
      response(
        JSON.stringify({
          verdict: "findings",
          findings: [
            {
              type: "contradiction",
              item_id: OTHER_ITEM,
              explanation: `Another hour. ${MARKERS.explanation}`,
            },
          ],
        }),
      ),
    ]);

    await processor(makeJob(request("ai.validate", validatePayload()), { attempts: 3 }));

    for (const marker of [MARKERS.question, MARKERS.answer, MARKERS.published]) {
      expect(sent(gateway)).toContain(marker);
    }
    expect(published().data).toMatchObject({
      status: "done",
      result: {
        verdict: "findings",
        compared: 1,
        findings: [{ item_id: OTHER_ITEM, explanation: `Another hour. ${MARKERS.explanation}` }],
      },
      usage: USAGE,
    });
    expectNoMarker(everything());
  });

  it("ai.triage: the result carries the clean question, the log carries no content", async () => {
    const { gateway, processor, published, everything } = realSetup([
      response(
        JSON.stringify({
          outcome: "new",
          question: `Do you open on Saturdays? ${MARKERS.newQuestion}`,
          category: MARKERS.newCategory,
        }),
      ),
    ]);

    await processor(makeJob(request("ai.triage", triagePayload()), { attempts: 3 }));

    expect(sent(gateway)).toContain(MARKERS.search);
    expect(published().data).toMatchObject({
      status: "done",
      result: {
        outcome: "new",
        question: `Do you open on Saturdays? ${MARKERS.newQuestion}`,
        category: MARKERS.newCategory,
      },
    });
    // The customer's search text is in no log line and in no result.
    expectNoMarker(everything());
    expect(JSON.stringify(published().data)).not.toContain(MARKERS.search);
  });

  it("ai.triage: a new question with personal data is published as a discard", async () => {
    // An invented number: repeated digits.
    const { processor, published, spies, everything } = realSetup([
      response(
        JSON.stringify({
          outcome: "new",
          question: "Can you call (11) 91111-1111?",
          category: null,
        }),
      ),
    ]);

    await processor(makeJob(request("ai.triage", triagePayload())));

    expect(published().data).toMatchObject({
      status: "done",
      result: { outcome: "discard", reason: "personal_data" },
      usage: USAGE,
    });
    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      outcome: "discard",
      reason: "personal_data",
    });
    expect(everything()).not.toContain("91111");
  });

  it("ai.generate_questions: the model gets the items, the result carries the questions, the log carries neither", async () => {
    const { gateway, copy, processor, published, spies, everything } = realSetup([
      response(
        JSON.stringify({
          questions: [
            { item_id: ITEM, text: `when do you open ${MARKERS.generated}` },
            // One the item already has, and one for an item that is not of the request.
            { item_id: ITEM, text: `when do you open? ${MARKERS.question}` },
            { item_id: OTHER_ITEM, text: `where do i park ${MARKERS.generated}` },
          ],
        }),
      ),
      response(
        JSON.stringify({
          questions: [
            `do you deliver ${MARKERS.generated}`,
            `do you open on weekends ${MARKERS.generated}`,
          ],
        }),
      ),
    ]);
    // The search finds nothing for the first question outside the base, and
    // the published item for the second.
    copy.retrieve.mockResolvedValueOnce([]);

    await processor(makeJob(request("ai.generate_questions", generatePayload()), { attempts: 3 }));

    // Two calls: the items, then what the base does not answer.
    expect(gateway.calls.map((call) => call.messages[0]?.content)).toEqual([
      GENERATE_SYSTEM_PROMPT,
      OFF_BASE_SYSTEM_PROMPT,
    ]);
    expect(sent(gateway)).toContain(MARKERS.question);
    expect(sent(gateway)).toContain(MARKERS.answer);
    expect(copy.readQuestions).toHaveBeenCalledWith(ORG, 60);
    expect(copy.retrieve).toHaveBeenCalledTimes(2);
    expect(copy.retrieve.mock.calls[0]?.[0]).toMatchObject({
      organizationId: ORG,
      source: "faq",
      topK: 1,
      minScore: 0.5,
    });

    const { name, data: result } = published();
    expect(name).toBe("ai.generate_questions");
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.generate_questions",
      status: "done",
      result: {
        questions: [
          { text: `when do you open ${MARKERS.generated}`, item_id: ITEM },
          { text: `do you deliver ${MARKERS.generated}`, item_id: null },
        ],
        dropped: 3,
      },
      usage: { input_tokens: 2400, output_tokens: 170, cost_usd_micros: 462, model: "gpt-4o-mini" },
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      status: "done",
      items: 1,
      questions_asked: 5,
      questions_written: 5,
      dropped: 3,
      model_calls: 2,
      input_tokens: 2400,
      model: "gpt-4o-mini",
    });
    expectNoMarker(everything());
  });

  it("ai.generate_questions: a search that cannot be made fails the request with what the model calls spent", async () => {
    const { copy, processor, published, everything } = realSetup([
      response(JSON.stringify({ questions: [] })),
      response(JSON.stringify({ questions: [`do you deliver ${MARKERS.generated}`] })),
    ]);
    copy.retrieve.mockRejectedValueOnce(
      Object.assign(new Error(`embedder echoed: ${MARKERS.error} ${MARKERS.generated}`), {
        name: "LLMProviderError",
        statusCode: 503,
      }),
    );

    const failure = await processor(
      makeJob(request("ai.generate_questions", generatePayload())),
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(KnowledgeTaskError);
    expect(`${(failure as Error).message} ${(failure as Error).stack ?? ""}`).not.toContain(
      "MARKER-",
    );
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.generate_questions",
      status: "failed",
      error: { code: "embedding_failed", message: KNOWLEDGE_ERROR_MESSAGES.embedding_failed },
      usage: { input_tokens: 2400, output_tokens: 170, cost_usd_micros: 462, model: "gpt-4o-mini" },
    });
    expectNoMarker(JSON.stringify(result));
    expectNoMarker(everything());
  });

  it("ai.evaluate: the agent gets its instructions and the excerpts, the judge the reference; the result carries the answer and the sentence, the log neither", async () => {
    const { gateway, gatewayFor, processor, published, spies, everything } = realSetup([
      response(`From Monday to Friday. ${MARKERS.agentAnswer}`),
      response(JSON.stringify({ passed: true, reason: `The same days. ${MARKERS.judgeReason}` }), {
        model: "gpt-4o",
      }),
    ]);

    await processor(makeJob(request("ai.evaluate", evaluatePayload()), { attempts: 3 }));

    // The answer call: the agent configuration of the organization and the excerpt.
    expect(gatewayFor.mock.calls.map(([model]) => model)).toEqual([undefined, "openai/gpt-4o"]);
    expect(gateway.calls).toHaveLength(2);
    const [answer, judgement] = gateway.calls;
    expect(answer!.meta).toEqual({ organizationId: ORG, purpose: "knowledge:evaluate:answer" });
    expect(answer!.messages[0]!.content).toContain(MARKERS.instructions);
    expect(answer!.messages[0]!.content).toContain(MARKERS.published);
    expect(answer!.messages[1]).toEqual({
      role: "user",
      content: `When do you open? ${MARKERS.question}`,
    });
    // The judge call: fixed system text, and the reference with the answer.
    expect(judgement!.meta).toEqual({ organizationId: ORG, purpose: "knowledge:evaluate:judge" });
    expect(judgement!.messages[0]!.content).toBe(EVALUATE_JUDGE_SYSTEM_PROMPT);
    expect(judgement!.messages[1]!.content).toContain(MARKERS.answer);
    expect(judgement!.messages[1]!.content).toContain(MARKERS.agentAnswer);
    expect(judgement!.messages[1]!.content).not.toContain(MARKERS.instructions);

    const { name, data: result } = published();
    expect(name).toBe("ai.evaluate");
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.evaluate",
      status: "done",
      result: {
        profile: null,
        answer_model: "openai/gpt-4o-mini",
        judge_model: "openai/gpt-4o",
        results: [
          {
            question_id: QUESTION,
            evaluated: true,
            outcome: "answered",
            handoff_cause: null,
            passed: true,
            judged: true,
            reason: `The same days. ${MARKERS.judgeReason}`,
            answer: `From Monday to Friday. ${MARKERS.agentAnswer}`,
            retrieved_item_ids: [ITEM],
            reference_retrieved: true,
            best_score: expect.closeTo(0.9, 9) as number,
          },
        ],
      },
      usage: ROUND_USAGE,
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expect(aiEvaluateResultSchema.safeParse((result as { result: unknown }).result).success).toBe(
      true,
    );
    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      job_id: "job-1",
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.evaluate",
      attempt: 1,
      attempts: 3,
      status: "done",
      mode: "full",
      questions: 1,
      evaluated: 1,
      passed: 1,
      handoffs: 0,
      judged: 1,
      changes: 0,
      model_calls: 2,
      ...ROUND_USAGE,
    });
    expectNoMarker(everything());
  });

  it("ai.evaluate in review: the pending text is what the agent reads, and the copy is not written", async () => {
    const { gateway, vectors, indexer, processor, published, everything } = realSetup([
      response(`From Monday to Saturday. ${MARKERS.agentAnswer}`),
      response(JSON.stringify({ passed: false, reason: `Another day. ${MARKERS.judgeReason}` }), {
        model: "gpt-4o",
      }),
    ]);
    // The text of the pending change of the request, as the index worker would index it.
    vectors.vector(
      [
        `What are the opening hours? ${MARKERS.question}`,
        `hours, ${MARKERS.keyword}`,
        `Monday to Saturday. ${MARKERS.answer}`,
      ].join("\n"),
      scored(0.95),
    );

    await processor(makeJob(request("ai.evaluate", reviewPayload())));

    const system = gateway.calls[0]!.messages[0]!.content;
    expect(system).toContain("Monday to Saturday.");
    // The published text of the changed item is left out of the search.
    expect(system).not.toContain(MARKERS.published);
    expect(published().data).toMatchObject({
      status: "done",
      result: {
        results: [
          {
            evaluated: true,
            outcome: "answered",
            passed: false,
            judged: true,
            retrieved_item_ids: [ITEM],
            best_score: expect.closeTo(0.95, 9) as number,
          },
        ],
      },
      usage: ROUND_USAGE,
    });
    expect(indexer.upsert).not.toHaveBeenCalled();
    expectNoMarker(everything());
  });

  it("ai.evaluate: a round that fails publishes failed with what it spent, and no text is anywhere", async () => {
    const { processor, published, everything } = realSetup([
      response(`From Monday to Friday. ${MARKERS.agentAnswer}`),
      response(`I think it passes. ${MARKERS.judgeReason}`, { model: "gpt-4o" }),
      response(`It passes. ${MARKERS.judgeReason}`, { model: "gpt-4o" }),
    ]);

    const failure = await processor(
      makeJob(request("ai.evaluate", evaluatePayload()), { attemptsMade: 0, attempts: 3 }),
    ).catch((e: unknown) => e);

    // The judge answered out of the format twice: failed at once, without retry.
    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect((failure as Error).message).not.toContain("MARKER-");
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.evaluate",
      status: "failed",
      error: { code: "llm_invalid_output", message: KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output },
      // One answer and two judgements; the model named is the one that answers.
      usage: {
        input_tokens: 3600,
        output_tokens: 255,
        cost_usd_micros: 231 + 2 * 3850,
        model: "openai/gpt-4o-mini",
      },
    });
    expectNoMarker(JSON.stringify(result));
    expectNoMarker(everything());
  });

  it("ai.evaluate: a search that cannot be made fails the round with its code, and the text of the provider is nowhere", async () => {
    const { vectors, processor, published, everything } = realSetup([]);
    vectors.embed.mockRejectedValueOnce(
      Object.assign(new Error(`embedder echoed: ${MARKERS.error} ${MARKERS.question}`), {
        name: "LLMProviderError",
        statusCode: 503,
      }),
    );

    const failure = await processor(makeJob(request("ai.evaluate", evaluatePayload()))).catch(
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(KnowledgeTaskError);
    expect(`${(failure as Error).message} ${(failure as Error).stack ?? ""}`).not.toContain(
      "MARKER-",
    );
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.evaluate",
      status: "failed",
      error: { code: "embedding_failed", message: KNOWLEDGE_ERROR_MESSAGES.embedding_failed },
    });
    expectNoMarker(JSON.stringify(result));
    expectNoMarker(everything());
  });

  it("ai.audit: the model gets the items of the group, the result carries the finding and its fix, the log carries neither", async () => {
    const finding = {
      type: "contradiction",
      severity: "high",
      explanation: `One says closed on Saturdays, the other open. ${MARKERS.explanation}`,
      fix: {
        kind: "rewrite",
        item_id: ITEM,
        question: `Do you open on Saturdays? ${MARKERS.fix}`,
        answer: `Yes, in the morning. ${MARKERS.fix}`,
      },
    };
    const { gateway, audited, indexer, processor, published, spies, everything } = realSetup([
      response(JSON.stringify({ findings: [{ ...finding, item_ids: [ITEM, OTHER_ITEM] }] })),
    ]);

    await processor(makeJob(request("ai.audit", auditPayload()), { attempts: 3 }));

    // One call, for the one group: the published item and the item in review.
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]!.meta).toEqual({ organizationId: ORG, purpose: "knowledge:audit" });
    expect(gateway.calls[0]!.messages[0]!.content).toBe(AUDIT_SYSTEM_PROMPT);
    // The text of the published item comes from the copy; the one in review, from the request.
    for (const marker of [MARKERS.published, MARKERS.question, MARKERS.answer, MARKERS.keyword]) {
      expect(gateway.calls[0]!.messages[1]!.content).toContain(marker);
    }
    expect(audited.readItems).toHaveBeenCalledWith(ORG, [ITEM]);

    const { name, data: result } = published();
    expect(name).toBe("ai.audit");
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit",
      status: "done",
      result: {
        audited: 2,
        skipped: 0,
        groups: 1,
        groups_left_out: 0,
        findings: [
          {
            ...finding,
            // Each item at the version that was read.
            items: [
              { item_id: ITEM, version_id: VERSION },
              { item_id: OTHER_ITEM, version_id: OTHER_VERSION },
            ],
          },
        ],
        findings_left_out: 0,
      },
      usage: USAGE,
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expect(aiAuditResultSchema.safeParse((result as { result: unknown }).result).success).toBe(
      true,
    );
    // The copy is read and never written.
    expect(indexer.upsert).not.toHaveBeenCalled();
    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      job_id: "job-1",
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit",
      attempt: 1,
      attempts: 3,
      status: "done",
      published: 1,
      in_review: 1,
      audited: 2,
      skipped: 0,
      groups: 1,
      groups_left_out: 0,
      findings: 1,
      findings_left_out: 0,
      model_calls: 1,
      ...USAGE,
    });
    expectNoMarker(everything());
  });

  it("ai.audit: a published item at another version than the copy holds is skipped, and no model is called", async () => {
    const { gateway, processor, published, spies } = realSetup([]);

    await processor(
      makeJob(
        request(
          "ai.audit",
          auditPayload({ published: [{ item_id: ITEM, version_id: OTHER_VERSION }] }),
        ),
      ),
    );

    expect(gateway.calls).toHaveLength(0);
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit",
      status: "done",
      // The item in review is all that was read: nothing to compare it with.
      result: {
        audited: 1,
        skipped: 1,
        groups: 0,
        groups_left_out: 0,
        findings: [],
        findings_left_out: 0,
      },
    });
    expect(result).not.toHaveProperty("usage");
    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      status: "done",
      audited: 1,
      skipped: 1,
      model_calls: 0,
    });
    expect(spies.info.mock.calls[0]?.[0]).not.toHaveProperty("model");
  });

  it("ai.audit: a model that answers out of the format twice fails the report at once, and no text is anywhere", async () => {
    const { gateway, processor, published, everything } = realSetup([
      response(`Let me look at them. ${MARKERS.explanation}`),
      response(`Here they are: ${MARKERS.explanation}`),
    ]);

    const failure = await processor(
      makeJob(request("ai.audit", auditPayload()), { attemptsMade: 0, attempts: 3 }),
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect((failure as Error).message).not.toContain("MARKER-");
    expect(gateway.calls).toHaveLength(2);
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit",
      status: "failed",
      error: { code: "llm_invalid_output", message: KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output },
      usage: { input_tokens: 2400, output_tokens: 170, cost_usd_micros: 462, model: "gpt-4o-mini" },
    });
    expectNoMarker(JSON.stringify(result));
    expectNoMarker(everything());
  });

  it("ai.audit: a vector that cannot be made fails the report with its code, and the text of the provider is nowhere", async () => {
    const { gateway, audited, processor, published, everything } = realSetup([]);
    audited.embed.mockRejectedValueOnce(
      Object.assign(new Error(`embedder echoed: ${MARKERS.error} ${MARKERS.question}`), {
        name: "LLMProviderError",
        statusCode: 503,
      }),
    );

    const failure = await processor(makeJob(request("ai.audit", auditPayload()))).catch(
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(KnowledgeTaskError);
    expect(`${(failure as Error).message} ${(failure as Error).stack ?? ""}`).not.toContain(
      "MARKER-",
    );
    expect(gateway.calls).toHaveLength(0);
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit",
      status: "failed",
      error: { code: "embedding_failed", message: KNOWLEDGE_ERROR_MESSAGES.embedding_failed },
    });
    expectNoMarker(JSON.stringify(result));
    expectNoMarker(everything());
  });

  it("ai.audit_chat: the model gets the items, the earlier messages and the message, the result carries the answer and the proposal, the log carries neither", async () => {
    const proposal = {
      type: "contradiction",
      severity: "high",
      explanation: `One says closed on Saturdays, the other open. ${MARKERS.explanation}`,
      fix: {
        kind: "rewrite",
        item_id: ITEM,
        question: `Do you open on Saturdays? ${MARKERS.fix}`,
        answer: `Yes, in the morning. ${MARKERS.fix}`,
      },
    };
    const { gateway, copy, indexer, processor, published, spies, everything } = realSetup([
      response(
        JSON.stringify({
          answer: `They do not say the same thing. ${MARKERS.auditorAnswer}`,
          cited_item_ids: [OTHER_ITEM, ITEM],
          proposal: { ...proposal, item_ids: [ITEM, OTHER_ITEM] },
        }),
      ),
    ]);

    await processor(makeJob(request("ai.audit_chat", auditChatPayload()), { attempts: 3 }));

    // One call, with the prompt and the purpose of the conversation.
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]!.meta).toEqual({
      organizationId: ORG,
      purpose: "knowledge:audit:chat",
    });
    expect(gateway.calls[0]!.messages[0]!.content).toBe(AUDIT_CHAT_SYSTEM_PROMPT);
    // The message and the earlier messages come from the request; the text of
    // the two items the person named, from the copy of the organization.
    for (const marker of [MARKERS.message, MARKERS.history, MARKERS.published]) {
      expect(gateway.calls[0]!.messages[1]!.content).toContain(marker);
    }
    expect(copy.retrieve.mock.calls[0]?.[0]).toMatchObject({ organizationId: ORG, source: "faq" });

    const { name, data: result } = published();
    expect(name).toBe("ai.audit_chat");
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit_chat",
      status: "done",
      result: {
        answer: `They do not say the same thing. ${MARKERS.auditorAnswer}`,
        cited_item_ids: [OTHER_ITEM, ITEM],
        proposal: {
          ...proposal,
          // Each item at the version the copy holds.
          items: [
            { item_id: ITEM, version_id: VERSION },
            { item_id: OTHER_ITEM, version_id: VERSION_PUBLISHED },
          ],
        },
      },
      usage: USAGE,
    });
    expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    expect(aiAuditChatResultSchema.safeParse((result as { result: unknown }).result).success).toBe(
      true,
    );
    // The copy is read and never written.
    expect(indexer.upsert).not.toHaveBeenCalled();
    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.info.mock.calls[0]?.[0]).toEqual({
      job_id: "job-1",
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit_chat",
      attempt: 1,
      attempts: 3,
      status: "done",
      shown: 2,
      cited: 2,
      proposal: true,
      ...USAGE,
    });
    expectNoMarker(everything());
    expect(everything()).not.toContain(ITEM);
    expect(everything()).not.toContain(OTHER_ITEM);
  });

  it("ai.audit_chat: a proposal the rules drop leaves a done result with the answer and no proposal", async () => {
    const { processor, published, spies } = realSetup([
      response(
        JSON.stringify({
          answer: `Only one item talks about that. ${MARKERS.auditorAnswer}`,
          cited_item_ids: [OTHER_ITEM],
          // About one item the model was shown and one it was not.
          proposal: {
            type: "overlap",
            severity: "low",
            item_ids: [OTHER_ITEM, QUESTION],
            explanation: `They say the same. ${MARKERS.explanation}`,
            fix: null,
          },
        }),
      ),
    ]);

    await processor(
      makeJob(request("ai.audit_chat", auditChatPayload({ item_ids: [] })), { attempts: 3 }),
    );

    expect(published().data).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit_chat",
      status: "done",
      result: {
        answer: `Only one item talks about that. ${MARKERS.auditorAnswer}`,
        cited_item_ids: [OTHER_ITEM],
        proposal: null,
      },
      usage: USAGE,
    });
    expect(spies.info.mock.calls[0]?.[0]).toMatchObject({
      status: "done",
      shown: 1,
      cited: 1,
      proposal: false,
    });
  });

  it("ai.audit_chat: a model that answers out of the format twice fails the request at once, and no text is anywhere", async () => {
    const { gateway, processor, published, everything } = realSetup([
      response(`Let me think about it. ${MARKERS.auditorAnswer}`),
      response(JSON.stringify({ answer: "  ", note: MARKERS.auditorAnswer })),
    ]);

    const failure = await processor(
      makeJob(request("ai.audit_chat", auditChatPayload()), { attemptsMade: 0, attempts: 3 }),
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect((failure as Error).message).not.toContain("MARKER-");
    expect(gateway.calls).toHaveLength(2);
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit_chat",
      status: "failed",
      error: { code: "llm_invalid_output", message: KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output },
      usage: { input_tokens: 2400, output_tokens: 170, cost_usd_micros: 462, model: "gpt-4o-mini" },
    });
    expectNoMarker(JSON.stringify(result));
    expectNoMarker(everything());
  });

  it("ai.audit_chat: a search that cannot be made fails the request with its code, and the text of the provider is nowhere", async () => {
    const { gateway, copy, processor, published, everything } = realSetup([]);
    copy.retrieve.mockRejectedValueOnce(
      Object.assign(new Error(`embedder echoed: ${MARKERS.error} ${MARKERS.message}`), {
        name: "LLMProviderError",
        statusCode: 503,
      }),
    );

    const failure = await processor(makeJob(request("ai.audit_chat", auditChatPayload()))).catch(
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(KnowledgeTaskError);
    expect(`${(failure as Error).message} ${(failure as Error).stack ?? ""}`).not.toContain(
      "MARKER-",
    );
    expect(gateway.calls).toHaveLength(0);
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit_chat",
      status: "failed",
      error: { code: "embedding_failed", message: KNOWLEDGE_ERROR_MESSAGES.embedding_failed },
    });
    expectNoMarker(JSON.stringify(result));
    expectNoMarker(everything());
  });

  it("the model answers out of the format twice: failed at once, and what it wrote is nowhere", async () => {
    const { gateway, processor, published, everything } = realSetup([
      response(`Let me think. ${MARKERS.suggestion}`),
      response(`Here it is: ${MARKERS.suggestion}`),
    ]);

    const failure = await processor(
      makeJob(request("ai.suggest_answer", suggestPayload()), { attemptsMade: 0, attempts: 3 }),
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect((failure as Error).message).not.toContain("MARKER-");
    expect(gateway.calls).toHaveLength(2);
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.suggest_answer",
      status: "failed",
      error: { code: "llm_invalid_output", message: KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output },
      usage: { input_tokens: 2400, output_tokens: 170, cost_usd_micros: 462, model: "gpt-4o-mini" },
    });
    expectNoMarker(JSON.stringify(result));
    expectNoMarker(everything());
  });

  it("the provider fails: failed with llm_failed on the last attempt, and its text is nowhere", async () => {
    const { processor, published, everything } = realSetup([
      Object.assign(new Error(`OpenAI API error 500: ${MARKERS.error} ${MARKERS.search}`), {
        name: "LLMProviderError",
        statusCode: 500,
      }),
    ]);

    const failure = await processor(makeJob(request("ai.triage", triagePayload()))).catch(
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(KnowledgeTaskError);
    // What BullMQ keeps of a failed job is the message and the stack.
    expect(`${(failure as Error).message} ${(failure as Error).stack ?? ""}`).not.toContain(
      "MARKER-",
    );
    const { data: result } = published();
    expect(result).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.triage",
      status: "failed",
      error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
    });
    expectNoMarker(JSON.stringify(result));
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
    const tasks = makeTasks();
    const add = vi.fn(async () => ({}));
    const made = makeLogger();
    const connection = { url: "redis://localhost:6379" };
    const worker = startKnowledgeWorker({
      connection,
      requestsQueueName: "test.knowledge.requests",
      indexer,
      tasks,
      results: { add } as never,
      logger: made.logger,
      ...over,
    }) as unknown as FakeWorker;
    return { worker, indexer, tasks, add, connection, ...made };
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

  it("the worker runs the tasks it was given", async () => {
    const { worker, tasks, add } = start();

    await worker.processor(makeJob(request("ai.triage", triagePayload())));

    expect(tasks.triage).toHaveBeenCalledWith(ORG, triagePayload());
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

describe("startKnowledgeBatchWorker", () => {
  type FakeWorker = {
    queueName: string;
    processor: (job: unknown) => Promise<unknown>;
    options: Record<string, unknown>;
    listeners: Record<string, (...args: unknown[]) => void>;
  };

  /** The two workers of one process: the same indexer, tasks, results queue and logger. */
  function start(over: { concurrency?: number } = {}) {
    const indexer = makeIndexer();
    const tasks = makeTasks();
    const add = vi.fn(async (_name: string, _data: KnowledgeResult, _opts?: unknown) => ({}));
    const made = makeLogger();
    const connection = { url: "redis://localhost:6379" };
    const shared = { connection, indexer, tasks, results: { add } as never, logger: made.logger };
    const requestsWorker = startKnowledgeWorker({
      ...shared,
      requestsQueueName: "test.knowledge.requests",
    }) as unknown as FakeWorker;
    const batchWorker = startKnowledgeBatchWorker({
      ...shared,
      batchQueueName: "test.knowledge.batch",
      ...over,
    }) as unknown as FakeWorker;
    return { requestsWorker, batchWorker, indexer, tasks, add, connection, ...made };
  }

  it("consumes the batch queue with the given connection and concurrency", () => {
    const { batchWorker, requestsWorker, connection } = start({ concurrency: 3 });

    expect(batchWorker.queueName).toBe("test.knowledge.batch");
    expect(batchWorker.options["connection"]).toBe(connection);
    expect(batchWorker.options["concurrency"]).toBe(3);
    // The other worker is on its own queue.
    expect(requestsWorker.queueName).toBe("test.knowledge.requests");
  });

  it("uses the concurrency of the environment when none is given: one long request at a time", () => {
    // KNOWLEDGE_BATCH_WORKER_CONCURRENCY is not set in the tests: the default applies.
    expect(start().batchWorker.options["concurrency"]).toBe(1);
  });

  it("keeps finished and failed jobs for as long as the worker of the requests queue does", () => {
    const { batchWorker, requestsWorker } = start();

    expect(batchWorker.options["removeOnComplete"]).toEqual({ age: 3600 });
    expect(batchWorker.options["removeOnFail"]).toEqual({ age: 86400 });
    expect(batchWorker.options["removeOnComplete"]).toEqual(
      requestsWorker.options["removeOnComplete"],
    );
    expect(batchWorker.options["removeOnFail"]).toEqual(requestsWorker.options["removeOnFail"]);
  });

  it("names the options that keep the lock of a job that runs for minutes", () => {
    const { batchWorker } = start();

    expect(KNOWLEDGE_BATCH_LOCK_OPTIONS).toEqual({
      lockDuration: 30_000,
      lockRenewTime: 15_000,
      stalledInterval: 30_000,
      maxStalledCount: 1,
    });
    expect(batchWorker.options).toMatchObject(KNOWLEDGE_BATCH_LOCK_OPTIONS);
    // The lock is renewed well before it expires, and the renewal is never turned off.
    expect(KNOWLEDGE_BATCH_LOCK_OPTIONS.lockRenewTime * 2).toBeLessThanOrEqual(
      KNOWLEDGE_BATCH_LOCK_OPTIONS.lockDuration,
    );
    expect(batchWorker.options).not.toHaveProperty("skipLockRenewal");
    expect(batchWorker.options).not.toHaveProperty("skipStalledCheck");
  });

  it("a long kind on the batch queue runs its task", async () => {
    const { batchWorker, tasks, add } = start();

    await batchWorker.processor(makeJob(request("ai.generate_questions", generatePayload())));

    expect(tasks.generateQuestions).toHaveBeenCalledWith(ORG, generatePayload());
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]?.[0]).toBe("ai.generate_questions");
    expect(add.mock.calls[0]?.[1]).toMatchObject({
      kind: "ai.generate_questions",
      status: "done",
      result: GENERATE_RESULT,
    });
  });

  it.each([
    ["index.upsert", upsertPayload()],
    ["index.reconcile", { keep: [ITEM] }],
    ["ai.suggest_answer", suggestPayload()],
    ["ai.validate", validatePayload()],
    ["ai.triage", triagePayload()],
  ])(
    "a short kind that arrives on the batch queue is processed all the same: %s",
    async (kind, payload) => {
      const { batchWorker, add } = start();

      await batchWorker.processor(makeJob(request(kind, payload)));

      expect(add).toHaveBeenCalledTimes(1);
      expect(add.mock.calls[0]?.[0]).toBe(kind);
      const result = add.mock.calls[0]?.[1];
      expect(result).toMatchObject({ request_id: REQUEST_ID, kind, status: "done" });
      expect(knowledgeResultSchema.safeParse(result).success).toBe(true);
    },
  );

  it("a long kind that arrives on the requests queue is processed all the same", async () => {
    const { requestsWorker, tasks, add } = start();

    await requestsWorker.processor(makeJob(request("ai.generate_questions", generatePayload())));

    expect(tasks.generateQuestions).toHaveBeenCalledWith(ORG, generatePayload());
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]?.[1]).toMatchObject({
      kind: "ai.generate_questions",
      status: "done",
      result: GENERATE_RESULT,
      usage: USAGE,
    });
  });

  it.each([
    ["the batch queue", "batchWorker"],
    ["the requests queue", "requestsWorker"],
  ] as const)("ai.evaluate on %s runs the round", async (_label, which) => {
    const made = start();

    await made[which].processor(
      makeJob(request("ai.evaluate", evaluatePayload()), { attempts: 3 }),
    );

    expect(made.tasks.evaluate).toHaveBeenCalledWith(ORG, evaluatePayload());
    expect(made.add).toHaveBeenCalledTimes(1);
    expect(made.add.mock.calls[0]?.[0]).toBe("ai.evaluate");
    expect(made.add.mock.calls[0]?.[1]).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.evaluate",
      status: "done",
      result: EVALUATE_RESULT,
      usage: USAGE,
    });
  });

  it.each([
    ["the batch queue", "batchWorker"],
    ["the requests queue", "requestsWorker"],
  ] as const)("ai.audit on %s runs the report", async (_label, which) => {
    const made = start();

    await made[which].processor(makeJob(request("ai.audit", auditPayload()), { attempts: 3 }));

    expect(made.tasks.audit).toHaveBeenCalledWith(ORG, auditPayload());
    expect(made.add).toHaveBeenCalledTimes(1);
    expect(made.add.mock.calls[0]?.[0]).toBe("ai.audit");
    expect(made.add.mock.calls[0]?.[1]).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit",
      status: "done",
      result: AUDIT_RESULT,
      usage: USAGE,
    });
  });

  it.each([
    ["the requests queue", "requestsWorker"],
    ["the batch queue", "batchWorker"],
  ] as const)("ai.audit_chat on %s runs the conversation", async (_label, which) => {
    const made = start();

    await made[which].processor(
      makeJob(request("ai.audit_chat", auditChatPayload()), { attempts: 3 }),
    );

    expect(made.tasks.auditChat).toHaveBeenCalledWith(ORG, auditChatPayload());
    // The report of the auditor is another task.
    expect(made.tasks.audit).not.toHaveBeenCalled();
    expect(made.add).toHaveBeenCalledTimes(1);
    expect(made.add.mock.calls[0]?.[0]).toBe("ai.audit_chat");
    expect(made.add.mock.calls[0]?.[1]).toEqual({
      request_id: REQUEST_ID,
      organization_id: ORG,
      kind: "ai.audit_chat",
      status: "done",
      result: AUDIT_CHAT_RESULT,
      usage: USAGE,
    });
  });

  it("the two workers answer on the same results queue", async () => {
    const { requestsWorker, batchWorker, add } = start();

    await requestsWorker.processor(makeJob(request("ai.triage", triagePayload())));
    await batchWorker.processor(makeJob(request("ai.generate_questions", generatePayload())));

    expect(add.mock.calls.map(([name]) => name)).toEqual(["ai.triage", "ai.generate_questions"]);
    expect(add.mock.calls.map(([, , opts]) => opts)).toEqual([
      KNOWLEDGE_RESULT_JOB_OPTIONS,
      KNOWLEDGE_RESULT_JOB_OPTIONS,
    ]);
  });

  it("logs an error of the worker itself without its text", () => {
    const { batchWorker, spies, everything } = start();

    // What BullMQ reports when a lock could not be renewed.
    batchWorker.listeners["error"]?.(
      Object.assign(new Error(`could not renew lock ${MARKERS.error}`), { code: "ECONNRESET" }),
    );

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.error.mock.calls[0]?.[0]).toEqual({
      cause_name: "Error",
      cause_code: "ECONNRESET",
    });
    expect(spies.error.mock.calls[0]?.[1]).toBe("knowledge batch worker error");
    expectNoMarker(everything());
  });
});
