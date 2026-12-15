import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_AI_KINDS,
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_CATEGORY_MAX_LENGTH,
  KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
  KNOWLEDGE_ERROR_MESSAGES,
  KNOWLEDGE_INDEX_KINDS,
  KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH,
  KNOWLEDGE_KEYWORD_MAX_LENGTH,
  KNOWLEDGE_KEYWORDS_MAX_ITEMS,
  KNOWLEDGE_LOCALE_MAX_LENGTH,
  KNOWLEDGE_LOCALE_MIN_LENGTH,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS,
  KNOWLEDGE_REQUEST_KINDS,
  KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
  KNOWLEDGE_RESULT_ERROR_CODES,
  KNOWLEDGE_RESULT_STATUSES,
  KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
  KNOWLEDGE_REVISION_MIN,
  KNOWLEDGE_SERVICE_CURRENCY_LENGTH,
  KNOWLEDGE_SERVICE_NAME_MAX_LENGTH,
  KNOWLEDGE_SERVICES_MAX_ITEMS,
  KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS,
  KNOWLEDGE_SUGGEST_MISSING_MAX_LENGTH,
  KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS,
  KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS,
  KNOWLEDGE_TRIAGE_DISCARD_REASONS,
  KNOWLEDGE_TRIAGE_OUTCOMES,
  KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH,
  KNOWLEDGE_USAGE_MODEL_MAX_LENGTH,
  KNOWLEDGE_VALIDATE_COMPARED_MAX,
  KNOWLEDGE_VALIDATE_EXPLANATION_MAX_LENGTH,
  KNOWLEDGE_VALIDATE_FINDING_TYPES,
  KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS,
  KNOWLEDGE_VALIDATE_VERDICTS,
  aiSuggestAnswerPayloadSchema,
  aiSuggestAnswerResultSchema,
  aiTriagePayloadSchema,
  aiTriageResultSchema,
  aiValidateFindingSchema,
  aiValidatePayloadSchema,
  aiValidateResultSchema,
  indexDeletePayloadSchema,
  indexDeleteResultSchema,
  indexReconcilePayloadSchema,
  indexReconcileResultSchema,
  indexUpsertPayloadSchema,
  indexUpsertResultSchema,
  knowledgeRequestSchema,
  knowledgeResultSchema,
  knowledgeServiceSchema,
  knowledgeUsageSchema,
  type AiSuggestAnswerResult,
  type AiTriageResult,
  type AiValidateResult,
  type IndexDeleteResult,
  type IndexReconcileResult,
  type IndexUpsertResult,
  type KnowledgeRequest,
  type KnowledgeResult,
  type KnowledgeUsage,
} from "../../../src/knowledge/messages.js";

// Made-up ids: the right shape for a UUID and nothing else.
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const ORGANIZATION_ID = "22222222-2222-4222-8222-222222222222";
const ITEM_ID = "33333333-3333-4333-8333-333333333333";
const VERSION_ID = "44444444-4444-4444-8444-444444444444";

/** `count` distinct made-up UUIDs. */
function itemIds(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
}

function upsertPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    item_id: ITEM_ID,
    version_id: VERSION_ID,
    revision: 3,
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm.",
    keywords: ["hours", "opening"],
    category: "General",
    sensitive: false,
    ...over,
  };
}

function deletePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { item_id: ITEM_ID, revision: 4, ...over };
}

function request(
  kind: string,
  payload: unknown,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return { request_id: REQUEST_ID, organization_id: ORGANIZATION_ID, kind, payload, ...over };
}

function without(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...source };
  delete copy[key];
  return copy;
}

const accepts = (value: unknown): boolean => knowledgeRequestSchema.safeParse(value).success;

describe("knowledge queues: names and vocabularies", () => {
  it("names the two queues", () => {
    expect(KNOWLEDGE_REQUESTS_QUEUE_DEFAULT).toBe("bevox.knowledge.requests");
    expect(KNOWLEDGE_RESULTS_QUEUE_DEFAULT).toBe("bevox.knowledge.results");
  });

  it("lists the request kinds, the result statuses and the error codes", () => {
    expect(KNOWLEDGE_REQUEST_KINDS).toEqual([
      "index.upsert",
      "index.delete",
      "index.reconcile",
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
    ]);
    expect(KNOWLEDGE_RESULT_STATUSES).toEqual(["done", "failed"]);
    expect(KNOWLEDGE_RESULT_ERROR_CODES).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "llm_failed",
      "llm_invalid_output",
    ]);
  });

  it("keeps the limits of the contract as constants", () => {
    expect(KNOWLEDGE_QUESTION_MAX_LENGTH).toBe(500);
    expect(KNOWLEDGE_ANSWER_MAX_LENGTH).toBe(4000);
    expect(KNOWLEDGE_KEYWORDS_MAX_ITEMS).toBe(20);
    expect(KNOWLEDGE_KEYWORD_MAX_LENGTH).toBe(60);
    expect(KNOWLEDGE_CATEGORY_MAX_LENGTH).toBe(80);
    expect(KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS).toBe(2000);
    expect(KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH).toBe(200);
    expect(KNOWLEDGE_REVISION_MIN).toBe(1);
  });

  it("has one fixed sentence for each error code, within the limit", () => {
    expect(Object.keys(KNOWLEDGE_ERROR_MESSAGES)).toEqual([...KNOWLEDGE_RESULT_ERROR_CODES]);
    for (const code of KNOWLEDGE_RESULT_ERROR_CODES) {
      const message = KNOWLEDGE_ERROR_MESSAGES[code];
      expect(message.length, code).toBeGreaterThan(0);
      expect(message.length, code).toBeLessThanOrEqual(KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH);
    }
  });
});

describe("knowledgeRequestSchema: index.upsert", () => {
  it("accepts a valid request and returns it as sent", () => {
    const sent = request("index.upsert", upsertPayload());
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    // The kind narrows the payload for the code that handles the request.
    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "index.upsert") {
      expect(typed.payload.sensitive).toBe(false);
    } else {
      expect.unreachable("the request was parsed as another kind");
    }
  });

  it.each([
    ["a question of 1 character", { question: "q" }],
    ["a question at the limit", { question: "q".repeat(500) }],
    ["an answer of 1 character", { answer: "a" }],
    ["an answer at the limit", { answer: "a".repeat(4000) }],
    ["no keywords", { keywords: [] }],
    ["20 keywords", { keywords: Array.from({ length: 20 }, (_, i) => `keyword-${i}`) }],
    ["a keyword at the limit", { keywords: ["k".repeat(60)] }],
    ["no category", { category: null }],
    ["a category at the limit", { category: "c".repeat(80) }],
    ["a sensitive item", { sensitive: true }],
    ["the first revision", { revision: 1 }],
    ["a large revision", { revision: 1_000_000 }],
  ])("accepts %s", (_label, over) => {
    expect(accepts(request("index.upsert", upsertPayload(over)))).toBe(true);
  });

  it.each([
    ["an empty question", { question: "" }],
    ["a question over the limit", { question: "q".repeat(501) }],
    ["an empty answer", { answer: "" }],
    ["an answer over the limit", { answer: "a".repeat(4001) }],
    ["21 keywords", { keywords: Array.from({ length: 21 }, (_, i) => `keyword-${i}`) }],
    ["an empty keyword", { keywords: [""] }],
    ["a keyword over the limit", { keywords: ["k".repeat(61)] }],
    ["a keyword that is not a string", { keywords: [7] }],
    ["keywords that are not a list", { keywords: "hours" }],
    ["an empty category", { category: "" }],
    ["a category over the limit", { category: "c".repeat(81) }],
    ["sensitive as a string", { sensitive: "no" }],
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["a version id that is not a UUID", { version_id: "v1" }],
    ["revision 0", { revision: 0 }],
    ["a negative revision", { revision: -1 }],
    ["a revision that is not an integer", { revision: 1.5 }],
    ["a revision that is a string", { revision: "3" }],
    ["a revision that is null", { revision: null }],
  ])("refuses %s", (_label, over) => {
    expect(accepts(request("index.upsert", upsertPayload(over)))).toBe(false);
  });

  it.each([
    "item_id",
    "version_id",
    "revision",
    "question",
    "answer",
    "keywords",
    "category",
    "sensitive",
  ])("refuses a payload without %s", (key) => {
    expect(accepts(request("index.upsert", without(upsertPayload(), key)))).toBe(false);
  });
});

describe("knowledgeRequestSchema: index.delete", () => {
  it("accepts a valid request and returns it as sent", () => {
    const sent = request("index.delete", deletePayload());
    expect(knowledgeRequestSchema.parse(sent)).toEqual(sent);
  });

  it("accepts the first revision", () => {
    expect(accepts(request("index.delete", deletePayload({ revision: 1 })))).toBe(true);
  });

  it.each([
    ["no item id", without(deletePayload(), "item_id")],
    ["an item id that is not a UUID", deletePayload({ item_id: "item-1" })],
    ["an item id that is not a string", deletePayload({ item_id: 7 })],
    ["no revision", without(deletePayload(), "revision")],
    ["revision 0", deletePayload({ revision: 0 })],
    ["a revision that is not an integer", deletePayload({ revision: 2.5 })],
    ["a revision that is a string", deletePayload({ revision: "4" })],
  ])("refuses %s", (_label, payload) => {
    expect(accepts(request("index.delete", payload))).toBe(false);
  });
});

describe("knowledgeRequestSchema: index.reconcile", () => {
  it("accepts a valid request and returns it as sent", () => {
    const sent = request("index.reconcile", { keep: [ITEM_ID] });
    expect(knowledgeRequestSchema.parse(sent)).toEqual(sent);
  });

  it("accepts an empty keep: no item stays", () => {
    expect(accepts(request("index.reconcile", { keep: [] }))).toBe(true);
  });

  it("accepts 2000 items to keep and refuses 2001", () => {
    expect(accepts(request("index.reconcile", { keep: itemIds(2000) }))).toBe(true);
    expect(accepts(request("index.reconcile", { keep: itemIds(2001) }))).toBe(false);
  });

  it.each([
    ["no keep", {}],
    ["a keep that is not a list", { keep: ITEM_ID }],
    ["an entry that is not a UUID", { keep: [ITEM_ID, "item-2"] }],
  ])("refuses %s", (_label, payload) => {
    expect(accepts(request("index.reconcile", payload))).toBe(false);
  });
});

describe("knowledgeRequestSchema: the payload is the one of the kind", () => {
  const payloads: Record<string, Record<string, unknown>> = {
    "index.upsert": upsertPayload(),
    "index.delete": deletePayload(),
    "index.reconcile": { keep: [ITEM_ID] },
  };

  it.each([
    ["index.upsert", "index.delete"],
    ["index.upsert", "index.reconcile"],
    ["index.delete", "index.upsert"],
    ["index.delete", "index.reconcile"],
    ["index.reconcile", "index.upsert"],
    ["index.reconcile", "index.delete"],
  ])("refuses %s with the payload of %s", (kind, payloadOf) => {
    expect(accepts(request(kind, payloads[payloadOf]))).toBe(false);
  });

  it.each([
    ["a kind outside the list", request("index.rebuild", payloads["index.delete"])],
    ["no kind", without(request("index.delete", payloads["index.delete"]), "kind")],
    ["no payload", without(request("index.delete", payloads["index.delete"]), "payload")],
    ["a payload that is not an object", request("index.delete", ITEM_ID)],
    ["a request that is not an object", "index.delete"],
    ["nothing", undefined],
  ])("refuses %s", (_label, value) => {
    expect(accepts(value)).toBe(false);
  });
});

describe("knowledgeRequestSchema: the envelope", () => {
  const valid = request("index.delete", deletePayload());

  it.each([
    ["no request id", without(valid, "request_id")],
    ["a request id that is not a UUID", { ...valid, request_id: "request-1" }],
    ["no organization id", without(valid, "organization_id")],
    ["an organization id that is not a UUID", { ...valid, organization_id: "org-1" }],
  ])("refuses %s", (_label, value) => {
    expect(accepts(value)).toBe(false);
  });
});

describe("knowledgeRequestSchema: an unknown key is refused anywhere", () => {
  it.each([
    ["in the request", request("index.delete", deletePayload(), { priority: 1 })],
    ["in an upsert payload", request("index.upsert", upsertPayload({ draft: "text" }))],
    ["in a delete payload", request("index.delete", deletePayload({ version_id: VERSION_ID }))],
    ["in a reconcile payload", request("index.reconcile", { keep: [], drop: [ITEM_ID] })],
  ])("%s", (_label, value) => {
    expect(accepts(value)).toBe(false);
  });
});

describe("the payload schemas on their own", () => {
  it("each one accepts its payload and refuses an unknown key", () => {
    expect(indexUpsertPayloadSchema.safeParse(upsertPayload()).success).toBe(true);
    expect(indexUpsertPayloadSchema.safeParse(upsertPayload({ extra: 1 })).success).toBe(false);

    expect(indexDeletePayloadSchema.safeParse(deletePayload()).success).toBe(true);
    expect(indexDeletePayloadSchema.safeParse(deletePayload({ extra: 1 })).success).toBe(false);

    expect(indexReconcilePayloadSchema.safeParse({ keep: [ITEM_ID] }).success).toBe(true);
    expect(indexReconcilePayloadSchema.safeParse({ keep: [], extra: 1 }).success).toBe(false);
  });
});

describe("knowledgeResultSchema", () => {
  function result(over: Record<string, unknown>): Record<string, unknown> {
    return {
      request_id: REQUEST_ID,
      organization_id: ORGANIZATION_ID,
      kind: "index.upsert",
      ...over,
    };
  }

  const done = result({
    status: "done",
    result: {
      item_id: ITEM_ID,
      version_id: VERSION_ID,
      chunks: 2,
      reembedded: true,
      applied: true,
    },
  });
  const failed = result({
    status: "failed",
    error: { code: "embedding_failed", message: "The embedding could not be computed." },
  });

  const acceptsResult = (value: unknown): boolean => knowledgeResultSchema.safeParse(value).success;

  it("accepts a done result and returns it as sent", () => {
    const parsed = knowledgeResultSchema.parse(done);
    expect(parsed).toEqual(done);

    // The status says which of `result` and `error` is there.
    const typed: KnowledgeResult = parsed;
    if (typed.status === "done") {
      expect(typed.result["chunks"]).toBe(2);
    } else {
      expect.unreachable("the result was parsed as failed");
    }
  });

  it.each([
    [
      "index.upsert",
      { item_id: ITEM_ID, version_id: VERSION_ID, chunks: 1, reembedded: false, applied: true },
    ],
    ["index.delete", { item_id: ITEM_ID, deleted: true, applied: true }],
    ["index.reconcile", { deleted: 3 }],
  ])("accepts a done result of %s", (kind, summary) => {
    expect(acceptsResult(result({ kind, status: "done", result: summary }))).toBe(true);
  });

  it("keeps result an open object: a key the kind does not list is still a valid message", () => {
    const summary = { deleted: 3, took_ms: 12 };
    expect(
      acceptsResult(result({ kind: "index.reconcile", status: "done", result: summary })),
    ).toBe(true);
  });

  it("accepts a failed result and returns it as sent", () => {
    expect(knowledgeResultSchema.parse(failed)).toEqual(failed);
  });

  it.each([...KNOWLEDGE_RESULT_ERROR_CODES])("accepts a failed result with the code %s", (code) => {
    expect(
      acceptsResult(result({ status: "failed", error: { code, message: "It did not work." } })),
    ).toBe(true);
  });

  it("accepts an error message of 1 and of 200 characters", () => {
    for (const message of ["m", "m".repeat(200)]) {
      expect(
        acceptsResult(result({ status: "failed", error: { code: "internal", message } })),
      ).toBe(true);
    }
  });

  it.each([
    ["a failed result without error", without(failed, "error")],
    ["a failed result that also carries a result", { ...failed, result: { deleted: 0 } }],
    ["a done result without result", without(done, "result")],
    ["a done result that also carries an error", { ...done, error: failed["error"] }],
    ["a result that is not an object", { ...done, result: "ok" }],
    ["a result that is a list", { ...done, result: [1] }],
    [
      "an error code outside the list",
      { ...failed, error: { code: "timeout", message: "It did not work." } },
    ],
    ["an error without code", { ...failed, error: { message: "It did not work." } }],
    ["an error without message", { ...failed, error: { code: "internal" } }],
    ["an empty error message", { ...failed, error: { code: "internal", message: "" } }],
    [
      "an error message over the limit",
      { ...failed, error: { code: "internal", message: "m".repeat(201) } },
    ],
    [
      "an unknown key in the error",
      { ...failed, error: { code: "internal", message: "It did not work.", stack: "trace" } },
    ],
    ["an unknown key in the result message", { ...done, attempts: 3 }],
    ["a status outside the list", { ...done, status: "skipped" }],
    ["no status", without(done, "status")],
    ["a kind outside the list", { ...done, kind: "index.rebuild" }],
    ["no kind", without(done, "kind")],
    ["a request id that is not a UUID", { ...done, request_id: "request-1" }],
    ["no organization id", without(done, "organization_id")],
  ])("refuses %s", (_label, value) => {
    expect(acceptsResult(value)).toBe(false);
  });
});

describe("the result of each kind", () => {
  const upsertResult: IndexUpsertResult = {
    item_id: ITEM_ID,
    version_id: VERSION_ID,
    chunks: 2,
    reembedded: true,
    applied: true,
  };
  const deleteResult: IndexDeleteResult = { item_id: ITEM_ID, deleted: true, applied: true };
  const reconcileResult: IndexReconcileResult = { deleted: 3 };

  it("index.upsert: item_id, version_id, chunks, reembedded and applied", () => {
    expect(indexUpsertResultSchema.parse(upsertResult)).toEqual(upsertResult);
    expect(Object.keys(indexUpsertResultSchema.shape)).toEqual([
      "item_id",
      "version_id",
      "chunks",
      "reembedded",
      "applied",
    ]);
  });

  it("index.upsert: a request that changed nothing has no new chunks and applied false", () => {
    const stale = { ...upsertResult, chunks: 0, reembedded: false, applied: false };
    expect(indexUpsertResultSchema.safeParse(stale).success).toBe(true);
  });

  it.each([
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["a version id that is not a UUID", { version_id: "v1" }],
    ["negative chunks", { chunks: -1 }],
    ["chunks that are not an integer", { chunks: 1.5 }],
    ["reembedded as a string", { reembedded: "yes" }],
    ["applied as a number", { applied: 1 }],
    ["an unknown key", { question: "text" }],
  ])("index.upsert refuses %s", (_label, over) => {
    expect(indexUpsertResultSchema.safeParse({ ...upsertResult, ...over }).success).toBe(false);
  });

  it.each(["item_id", "version_id", "chunks", "reembedded", "applied"])(
    "index.upsert refuses a result without %s",
    (key) => {
      expect(indexUpsertResultSchema.safeParse(without(upsertResult, key)).success).toBe(false);
    },
  );

  it("index.delete: item_id, deleted and applied", () => {
    expect(indexDeleteResultSchema.parse(deleteResult)).toEqual(deleteResult);
    expect(Object.keys(indexDeleteResultSchema.shape)).toEqual(["item_id", "deleted", "applied"]);
  });

  it.each([
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["deleted as a number", { deleted: 1 }],
    ["applied as a string", { applied: "no" }],
    ["an unknown key", { chunks: 0 }],
  ])("index.delete refuses %s", (_label, over) => {
    expect(indexDeleteResultSchema.safeParse({ ...deleteResult, ...over }).success).toBe(false);
  });

  it.each(["item_id", "deleted", "applied"])("index.delete refuses a result without %s", (key) => {
    expect(indexDeleteResultSchema.safeParse(without(deleteResult, key)).success).toBe(false);
  });

  it("index.reconcile: deleted, a count", () => {
    expect(indexReconcileResultSchema.parse(reconcileResult)).toEqual(reconcileResult);
    expect(indexReconcileResultSchema.safeParse({ deleted: 0 }).success).toBe(true);
    expect(Object.keys(indexReconcileResultSchema.shape)).toEqual(["deleted"]);
  });

  it.each([
    ["a negative count", { deleted: -1 }],
    ["a count that is not an integer", { deleted: 0.5 }],
    ["a boolean", { deleted: true }],
    ["no count", {}],
    ["an unknown key", { deleted: 1, applied: true }],
  ])("index.reconcile refuses %s", (_label, value) => {
    expect(indexReconcileResultSchema.safeParse(value).success).toBe(false);
  });

  it("each one fits the result of a done message", () => {
    for (const [kind, summary] of [
      ["index.upsert", upsertResult],
      ["index.delete", deleteResult],
      ["index.reconcile", reconcileResult],
    ] as const) {
      const message = {
        request_id: REQUEST_ID,
        organization_id: ORGANIZATION_ID,
        kind,
        status: "done",
        result: summary,
      };
      expect(knowledgeResultSchema.safeParse(message).success, kind).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// The kinds that call a model (contract 1.4.0)
// ---------------------------------------------------------------------------

// Invented content: no organization, service or person is real.
function servicePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Consultation",
    duration_minutes: 30,
    price_amount: 120.5,
    currency: "BRL",
    ...over,
  };
}

function suggestPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    question: "Do you open on Saturdays?",
    category: "General",
    locale: "pt-BR",
    instructions: "Answer in a friendly tone and keep it short.",
    services: [servicePayload()],
    ...over,
  };
}

function validatePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    item_id: ITEM_ID,
    version_id: VERSION_ID,
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm.",
    category: "General",
    keywords: ["hours", "opening"],
    sensitive: false,
    locale: "pt-BR",
    ...over,
  };
}

function candidate(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { item_id: ITEM_ID, question: "Do you open on weekends?", ...over };
}

function triagePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    text: "do you open on saturday",
    locale: "pt-BR",
    candidates: [candidate()],
    ...over,
  };
}

describe("knowledge queues: the kinds and limits of the tasks that call a model", () => {
  it("lists the index kinds, then the kinds that call a model", () => {
    expect(KNOWLEDGE_INDEX_KINDS).toEqual(["index.upsert", "index.delete", "index.reconcile"]);
    expect(KNOWLEDGE_AI_KINDS).toEqual(["ai.suggest_answer", "ai.validate", "ai.triage"]);
    expect(KNOWLEDGE_REQUEST_KINDS).toEqual([...KNOWLEDGE_INDEX_KINDS, ...KNOWLEDGE_AI_KINDS]);
  });

  it("lists the vocabularies of the results", () => {
    expect(KNOWLEDGE_VALIDATE_VERDICTS).toEqual(["consistent", "findings"]);
    expect(KNOWLEDGE_VALIDATE_FINDING_TYPES).toEqual(["contradiction", "overlap", "ambiguity"]);
    expect(KNOWLEDGE_TRIAGE_OUTCOMES).toEqual(["match", "new", "discard"]);
    expect(KNOWLEDGE_TRIAGE_DISCARD_REASONS).toEqual([
      "not_a_question",
      "personal_data",
      "unclear",
    ]);
  });

  it("keeps the new limits of the contract as constants", () => {
    expect(KNOWLEDGE_LOCALE_MIN_LENGTH).toBe(2);
    expect(KNOWLEDGE_LOCALE_MAX_LENGTH).toBe(35);
    expect(KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH).toBe(8000);
    expect(KNOWLEDGE_SERVICES_MAX_ITEMS).toBe(50);
    expect(KNOWLEDGE_SERVICE_NAME_MAX_LENGTH).toBe(200);
    expect(KNOWLEDGE_SERVICE_CURRENCY_LENGTH).toBe(3);
    expect(KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH).toBe(1000);
    expect(KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS).toBe(200);
    expect(KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS).toBe(5);
    expect(KNOWLEDGE_SUGGEST_MISSING_MAX_LENGTH).toBe(200);
    expect(KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS).toBe(5);
    expect(KNOWLEDGE_VALIDATE_COMPARED_MAX).toBe(20);
    expect(KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS).toBe(20);
    expect(KNOWLEDGE_VALIDATE_EXPLANATION_MAX_LENGTH).toBe(500);
    expect(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH).toBe(120);
  });

  it("has a fixed sentence for the two error codes of the model", () => {
    expect(KNOWLEDGE_ERROR_MESSAGES.llm_failed).toBe("The model call failed.");
    expect(KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output).toBe(
      "The model did not answer in the expected format.",
    );
  });
});

describe("knowledgeRequestSchema: ai.suggest_answer", () => {
  const withService = (over: Record<string, unknown>): Record<string, unknown> =>
    request("ai.suggest_answer", suggestPayload({ services: [servicePayload(over)] }));

  it("accepts a valid request and returns it as sent", () => {
    const sent = request("ai.suggest_answer", suggestPayload());
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    // The kind narrows the payload for the code that handles the request.
    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "ai.suggest_answer") {
      expect(typed.payload.services[0]?.currency).toBe("BRL");
    } else {
      expect.unreachable("the request was parsed as another kind");
    }
  });

  it.each([
    ["a question of 1 character", { question: "q" }],
    ["a question at the limit", { question: "q".repeat(500) }],
    ["no category", { category: null }],
    ["a category at the limit", { category: "c".repeat(80) }],
    ["a locale of 2 characters", { locale: "pt" }],
    ["a locale at the limit", { locale: "l".repeat(35) }],
    ["empty instructions", { instructions: "" }],
    ["instructions at the limit", { instructions: "i".repeat(8000) }],
    ["no services", { services: [] }],
    ["50 services", { services: Array.from({ length: 50 }, () => servicePayload()) }],
  ])("accepts %s", (_label, over) => {
    expect(accepts(request("ai.suggest_answer", suggestPayload(over)))).toBe(true);
  });

  it.each([
    ["a name of 1 character", { name: "n" }],
    ["a name at the limit", { name: "n".repeat(200) }],
    ["a duration of 0 minutes", { duration_minutes: 0 }],
    ["no price", { price_amount: null }],
    ["a price of 0", { price_amount: 0 }],
    ["a price with cents", { price_amount: 49.9 }],
  ])("accepts a service with %s", (_label, over) => {
    expect(accepts(withService(over))).toBe(true);
  });

  it.each([
    ["an empty question", { question: "" }],
    ["a question over the limit", { question: "q".repeat(501) }],
    ["a question that is null", { question: null }],
    ["an empty category", { category: "" }],
    ["a category over the limit", { category: "c".repeat(81) }],
    ["a locale of 1 character", { locale: "p" }],
    ["a locale over the limit", { locale: "l".repeat(36) }],
    ["a locale that is null", { locale: null }],
    ["instructions over the limit", { instructions: "i".repeat(8001) }],
    ["instructions that are null", { instructions: null }],
    ["instructions that are a list", { instructions: ["Be friendly."] }],
    ["51 services", { services: Array.from({ length: 51 }, () => servicePayload()) }],
    ["services that are not a list", { services: servicePayload() }],
    ["a service that is a string", { services: ["Consultation"] }],
  ])("refuses %s", (_label, over) => {
    expect(accepts(request("ai.suggest_answer", suggestPayload(over)))).toBe(false);
  });

  it.each([
    ["an empty name", { name: "" }],
    ["a name over the limit", { name: "n".repeat(201) }],
    ["a negative duration", { duration_minutes: -1 }],
    ["a duration that is not an integer", { duration_minutes: 30.5 }],
    ["a duration that is a string", { duration_minutes: "30" }],
    ["a duration that is null", { duration_minutes: null }],
    ["a negative price", { price_amount: -0.01 }],
    ["a price that is a string", { price_amount: "120.50" }],
    ["a currency of 2 characters", { currency: "BR" }],
    ["a currency of 4 characters", { currency: "BRLL" }],
    ["a currency that is null", { currency: null }],
    ["an unknown key", { description: "text" }],
  ])("refuses a service with %s", (_label, over) => {
    expect(accepts(withService(over))).toBe(false);
  });

  it.each(["question", "category", "locale", "instructions", "services"])(
    "refuses a payload without %s",
    (key) => {
      expect(accepts(request("ai.suggest_answer", without(suggestPayload(), key)))).toBe(false);
    },
  );

  it.each(["name", "duration_minutes", "price_amount", "currency"])(
    "refuses a service without %s",
    (key) => {
      const services = [without(servicePayload(), key)];
      expect(accepts(request("ai.suggest_answer", suggestPayload({ services })))).toBe(false);
    },
  );
});

describe("knowledgeRequestSchema: ai.validate", () => {
  it("accepts a valid request and returns it as sent", () => {
    const sent = request("ai.validate", validatePayload());
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "ai.validate") {
      expect(typed.payload.version_id).toBe(VERSION_ID);
    } else {
      expect.unreachable("the request was parsed as another kind");
    }
  });

  it.each([
    ["a question at the limit", { question: "q".repeat(500) }],
    ["no answer yet", { answer: null }],
    ["an answer of 1 character", { answer: "a" }],
    ["an answer at the limit", { answer: "a".repeat(4000) }],
    ["no category", { category: null }],
    ["a category at the limit", { category: "c".repeat(80) }],
    ["no keywords", { keywords: [] }],
    ["20 keywords", { keywords: Array.from({ length: 20 }, (_, i) => `keyword-${i}`) }],
    ["a keyword at the limit", { keywords: ["k".repeat(60)] }],
    ["a sensitive item", { sensitive: true }],
    ["a locale of 2 characters", { locale: "en" }],
    ["a locale at the limit", { locale: "l".repeat(35) }],
  ])("accepts %s", (_label, over) => {
    expect(accepts(request("ai.validate", validatePayload(over)))).toBe(true);
  });

  it.each([
    ["an empty question", { question: "" }],
    ["a question over the limit", { question: "q".repeat(501) }],
    ["an empty answer", { answer: "" }],
    ["an answer over the limit", { answer: "a".repeat(4001) }],
    ["an empty category", { category: "" }],
    ["a category over the limit", { category: "c".repeat(81) }],
    ["21 keywords", { keywords: Array.from({ length: 21 }, (_, i) => `keyword-${i}`) }],
    ["an empty keyword", { keywords: [""] }],
    ["a keyword over the limit", { keywords: ["k".repeat(61)] }],
    ["keywords that are null", { keywords: null }],
    ["sensitive as a string", { sensitive: "no" }],
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["a version id that is not a UUID", { version_id: "v1" }],
    ["a locale of 1 character", { locale: "p" }],
    ["a locale over the limit", { locale: "l".repeat(36) }],
    // The request does not touch the search copy: it carries no revision.
    ["a revision", { revision: 3 }],
  ])("refuses %s", (_label, over) => {
    expect(accepts(request("ai.validate", validatePayload(over)))).toBe(false);
  });

  it.each([
    "item_id",
    "version_id",
    "question",
    "answer",
    "category",
    "keywords",
    "sensitive",
    "locale",
  ])("refuses a payload without %s", (key) => {
    expect(accepts(request("ai.validate", without(validatePayload(), key)))).toBe(false);
  });
});

describe("knowledgeRequestSchema: ai.triage", () => {
  it("accepts a valid request and returns it as sent", () => {
    const sent = request("ai.triage", triagePayload());
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "ai.triage") {
      expect(typed.payload.candidates[0]?.item_id).toBe(ITEM_ID);
    } else {
      expect.unreachable("the request was parsed as another kind");
    }
  });

  it.each([
    ["a text of 1 character", { text: "t" }],
    ["a text at the limit", { text: "t".repeat(1000) }],
    ["a locale of 2 characters", { locale: "fr" }],
    ["no candidates", { candidates: [] }],
    [
      "a candidate question at the limit",
      { candidates: [candidate({ question: "q".repeat(500) })] },
    ],
  ])("accepts %s", (_label, over) => {
    expect(accepts(request("ai.triage", triagePayload(over)))).toBe(true);
  });

  it("accepts 200 candidates and refuses 201", () => {
    const candidates = (count: number) => itemIds(count).map((item_id) => candidate({ item_id }));
    expect(accepts(request("ai.triage", triagePayload({ candidates: candidates(200) })))).toBe(
      true,
    );
    expect(accepts(request("ai.triage", triagePayload({ candidates: candidates(201) })))).toBe(
      false,
    );
  });

  it.each([
    ["an empty text", { text: "" }],
    ["a text over the limit", { text: "t".repeat(1001) }],
    ["a text that is null", { text: null }],
    ["a locale of 1 character", { locale: "p" }],
    ["a locale over the limit", { locale: "l".repeat(36) }],
    ["candidates that are not a list", { candidates: candidate() }],
    ["a candidate that is a string", { candidates: ["Do you open on weekends?"] }],
    [
      "a candidate with an item id that is not a UUID",
      { candidates: [candidate({ item_id: "item-1" })] },
    ],
    ["a candidate with an empty question", { candidates: [candidate({ question: "" })] }],
    [
      "a candidate with a question over the limit",
      { candidates: [candidate({ question: "q".repeat(501) })] },
    ],
    ["a candidate without item id", { candidates: [without(candidate(), "item_id")] }],
    ["a candidate without question", { candidates: [without(candidate(), "question")] }],
    ["an unknown key in a candidate", { candidates: [candidate({ answer: "text" })] }],
  ])("refuses %s", (_label, over) => {
    expect(accepts(request("ai.triage", triagePayload(over)))).toBe(false);
  });

  it.each(["text", "locale", "candidates"])("refuses a payload without %s", (key) => {
    expect(accepts(request("ai.triage", without(triagePayload(), key)))).toBe(false);
  });
});

describe("knowledgeRequestSchema: the new kinds keep the rules of the envelope", () => {
  const payloads: Record<string, Record<string, unknown>> = {
    "index.upsert": upsertPayload(),
    "index.delete": deletePayload(),
    "index.reconcile": { keep: [ITEM_ID] },
    "ai.suggest_answer": suggestPayload(),
    "ai.validate": validatePayload(),
    "ai.triage": triagePayload(),
  };
  const pairs = KNOWLEDGE_REQUEST_KINDS.flatMap((kind) =>
    KNOWLEDGE_REQUEST_KINDS.filter(
      (payloadOf) => payloadOf !== kind && (kind.startsWith("ai.") || payloadOf.startsWith("ai.")),
    ).map((payloadOf) => [kind, payloadOf] as const),
  );

  it("has a payload for each kind", () => {
    expect(Object.keys(payloads)).toEqual([...KNOWLEDGE_REQUEST_KINDS]);
    for (const kind of KNOWLEDGE_REQUEST_KINDS) {
      expect(accepts(request(kind, payloads[kind])), kind).toBe(true);
    }
    // 3 new kinds under the 5 other payloads, and 3 old kinds under the 3 new payloads.
    expect(pairs).toHaveLength(24);
  });

  it.each(pairs)("refuses %s with the payload of %s", (kind, payloadOf) => {
    expect(accepts(request(kind, payloads[payloadOf]))).toBe(false);
  });

  it.each([
    ["a kind outside the list", request("ai.rewrite", suggestPayload())],
    ["an unknown key in the request", request("ai.triage", triagePayload(), { priority: 1 })],
    [
      "an unknown key in a suggestion payload",
      request("ai.suggest_answer", suggestPayload({ answer: "text" })),
    ],
    [
      "an unknown key in a validation payload",
      request("ai.validate", validatePayload({ draft: "text" })),
    ],
    [
      "an unknown key in a triage payload",
      request("ai.triage", triagePayload({ contact: "text" })),
    ],
    ["no payload", without(request("ai.triage", triagePayload()), "payload")],
    ["a payload that is a string", request("ai.triage", "do you open on saturday")],
    [
      "a request id that is not a UUID",
      request("ai.validate", validatePayload(), { request_id: "request-1" }),
    ],
    ["no organization id", without(request("ai.validate", validatePayload()), "organization_id")],
  ])("refuses %s", (_label, value) => {
    expect(accepts(value)).toBe(false);
  });
});

describe("the payload schemas of the new kinds on their own", () => {
  it("each one accepts its payload and refuses an unknown key", () => {
    expect(aiSuggestAnswerPayloadSchema.safeParse(suggestPayload()).success).toBe(true);
    expect(aiSuggestAnswerPayloadSchema.safeParse(suggestPayload({ extra: 1 })).success).toBe(
      false,
    );

    expect(aiValidatePayloadSchema.safeParse(validatePayload()).success).toBe(true);
    expect(aiValidatePayloadSchema.safeParse(validatePayload({ extra: 1 })).success).toBe(false);

    expect(aiTriagePayloadSchema.safeParse(triagePayload()).success).toBe(true);
    expect(aiTriagePayloadSchema.safeParse(triagePayload({ extra: 1 })).success).toBe(false);

    expect(knowledgeServiceSchema.safeParse(servicePayload()).success).toBe(true);
    expect(knowledgeServiceSchema.safeParse(servicePayload({ extra: 1 })).success).toBe(false);
  });

  it("each one lists its keys in the order of the contract", () => {
    expect(Object.keys(aiSuggestAnswerPayloadSchema.shape)).toEqual([
      "question",
      "category",
      "locale",
      "instructions",
      "services",
    ]);
    expect(Object.keys(knowledgeServiceSchema.shape)).toEqual([
      "name",
      "duration_minutes",
      "price_amount",
      "currency",
    ]);
    expect(Object.keys(aiValidatePayloadSchema.shape)).toEqual([
      "item_id",
      "version_id",
      "question",
      "answer",
      "category",
      "keywords",
      "sensitive",
      "locale",
    ]);
    expect(Object.keys(aiTriagePayloadSchema.shape)).toEqual(["text", "locale", "candidates"]);
  });
});

describe("the result of each kind that calls a model", () => {
  const suggestResult: AiSuggestAnswerResult = {
    suggestion: "Yes, we open on Saturdays, from 9 am to 1 pm.",
    missing: ["Opening hours on holidays"],
    used_item_ids: [ITEM_ID],
    compared: 4,
  };
  const finding = {
    type: "contradiction",
    item_id: ITEM_ID,
    explanation: "The published item says there is no service on Saturdays.",
  } as const;
  const consistent: AiValidateResult = { verdict: "consistent", compared: 6, findings: [] };
  const withFindings: AiValidateResult = { verdict: "findings", compared: 6, findings: [finding] };
  const match: AiTriageResult = { outcome: "match", item_id: ITEM_ID };
  const fresh: AiTriageResult = {
    outcome: "new",
    question: "Do you open on Saturdays?",
    category: "General",
  };
  const discard: AiTriageResult = { outcome: "discard", reason: "not_a_question" };

  it("ai.suggest_answer: suggestion, missing, used_item_ids and compared", () => {
    expect(aiSuggestAnswerResultSchema.parse(suggestResult)).toEqual(suggestResult);
    expect(Object.keys(aiSuggestAnswerResultSchema.shape)).toEqual([
      "suggestion",
      "missing",
      "used_item_ids",
      "compared",
    ]);
  });

  it.each([
    ["a suggestion of 1 character", { suggestion: "s" }],
    ["a suggestion at the limit", { suggestion: "s".repeat(4000) }],
    ["nothing missing", { missing: [] }],
    ["5 missing entries", { missing: Array.from({ length: 5 }, (_, i) => `missing-${i}`) }],
    ["a missing entry at the limit", { missing: ["m".repeat(200)] }],
    ["no used item", { used_item_ids: [] }],
    ["5 used items", { used_item_ids: itemIds(5) }],
    ["nothing compared", { compared: 0 }],
    ["many items compared", { compared: 2000 }],
  ])("ai.suggest_answer accepts %s", (_label, over) => {
    expect(aiSuggestAnswerResultSchema.safeParse({ ...suggestResult, ...over }).success).toBe(true);
  });

  it.each([
    ["an empty suggestion", { suggestion: "" }],
    ["a suggestion over the limit", { suggestion: "s".repeat(4001) }],
    ["a suggestion that is null", { suggestion: null }],
    ["6 missing entries", { missing: Array.from({ length: 6 }, (_, i) => `missing-${i}`) }],
    ["an empty missing entry", { missing: [""] }],
    ["a missing entry over the limit", { missing: ["m".repeat(201)] }],
    ["missing as a string", { missing: "holidays" }],
    ["6 used items", { used_item_ids: itemIds(6) }],
    ["a used item that is not a UUID", { used_item_ids: ["item-1"] }],
    ["a negative compared", { compared: -1 }],
    ["a compared that is not an integer", { compared: 1.5 }],
    ["an unknown key", { answer: "text" }],
  ])("ai.suggest_answer refuses %s", (_label, over) => {
    expect(aiSuggestAnswerResultSchema.safeParse({ ...suggestResult, ...over }).success).toBe(
      false,
    );
  });

  it.each(["suggestion", "missing", "used_item_ids", "compared"])(
    "ai.suggest_answer refuses a result without %s",
    (key) => {
      expect(aiSuggestAnswerResultSchema.safeParse(without(suggestResult, key)).success).toBe(
        false,
      );
    },
  );

  it("ai.validate: verdict, compared and findings", () => {
    expect(aiValidateResultSchema.parse(consistent)).toEqual(consistent);
    expect(aiValidateResultSchema.parse(withFindings)).toEqual(withFindings);
    expect(Object.keys(aiValidateResultSchema.shape)).toEqual(["verdict", "compared", "findings"]);
    expect(Object.keys(aiValidateFindingSchema.shape)).toEqual(["type", "item_id", "explanation"]);
  });

  it("ai.validate refuses the two impossible combinations", () => {
    // consistent, and yet something was found.
    expect(aiValidateResultSchema.safeParse({ ...consistent, findings: [finding] }).success).toBe(
      false,
    );
    // findings, and yet the list is empty.
    expect(aiValidateResultSchema.safeParse({ ...withFindings, findings: [] }).success).toBe(false);
  });

  it.each([
    ["consistent with nothing compared", { ...consistent, compared: 0 }],
    ["consistent with 20 items compared", { ...consistent, compared: 20 }],
    ...["contradiction", "overlap", "ambiguity"].map(
      (type) =>
        [`a finding of type ${type}`, { ...withFindings, findings: [{ ...finding, type }] }] as [
          string,
          Record<string, unknown>,
        ],
    ),
    [
      "20 findings",
      { ...withFindings, findings: itemIds(20).map((item_id) => ({ ...finding, item_id })) },
    ],
    [
      "an explanation of 1 character",
      { ...withFindings, findings: [{ ...finding, explanation: "e" }] },
    ],
    [
      "an explanation at the limit",
      { ...withFindings, findings: [{ ...finding, explanation: "e".repeat(500) }] },
    ],
  ])("ai.validate accepts %s", (_label, value) => {
    expect(aiValidateResultSchema.safeParse(value).success).toBe(true);
  });

  it.each([
    ["a verdict outside the list", { ...consistent, verdict: "ok" }],
    ["21 items compared", { ...consistent, compared: 21 }],
    ["a negative compared", { ...consistent, compared: -1 }],
    ["a compared that is not an integer", { ...consistent, compared: 2.5 }],
    [
      "21 findings",
      { ...withFindings, findings: itemIds(21).map((item_id) => ({ ...finding, item_id })) },
    ],
    ["findings that are not a list", { ...withFindings, findings: finding }],
    [
      "a finding type outside the list",
      { ...withFindings, findings: [{ ...finding, type: "typo" }] },
    ],
    [
      "a finding with an item id that is not a UUID",
      { ...withFindings, findings: [{ ...finding, item_id: "item-1" }] },
    ],
    [
      "a finding with an empty explanation",
      { ...withFindings, findings: [{ ...finding, explanation: "" }] },
    ],
    [
      "a finding with an explanation over the limit",
      { ...withFindings, findings: [{ ...finding, explanation: "e".repeat(501) }] },
    ],
    ["a finding without type", { ...withFindings, findings: [without(finding, "type")] }],
    ["a finding without item id", { ...withFindings, findings: [without(finding, "item_id")] }],
    [
      "a finding without explanation",
      { ...withFindings, findings: [without(finding, "explanation")] },
    ],
    [
      "an unknown key in a finding",
      { ...withFindings, findings: [{ ...finding, answer: "text" }] },
    ],
    ["an unknown key", { ...consistent, answer: "text" }],
    ["no verdict", without(consistent, "verdict")],
    ["no compared", without(consistent, "compared")],
    ["no findings", without(consistent, "findings")],
  ])("ai.validate refuses %s", (_label, value) => {
    expect(aiValidateResultSchema.safeParse(value).success).toBe(false);
  });

  it("ai.triage: one shape for each outcome", () => {
    expect(aiTriageResultSchema.parse(match)).toEqual(match);
    expect(aiTriageResultSchema.parse(fresh)).toEqual(fresh);
    expect(aiTriageResultSchema.parse(discard)).toEqual(discard);
    expect(aiTriageResultSchema.options.map((option) => Object.keys(option.shape))).toEqual([
      ["outcome", "item_id"],
      ["outcome", "question", "category"],
      ["outcome", "reason"],
    ]);

    // The outcome says which fields are there.
    const typed: AiTriageResult = aiTriageResultSchema.parse(fresh);
    if (typed.outcome === "new") {
      expect(typed.question).toBe("Do you open on Saturdays?");
    } else {
      expect.unreachable("the result was parsed as another outcome");
    }
  });

  it.each([
    ["a new candidate with no category", { ...fresh, category: null }],
    ["a new candidate with a question of 1 character", { ...fresh, question: "q" }],
    ["a new candidate with a question at the limit", { ...fresh, question: "q".repeat(500) }],
    ["a new candidate with a category at the limit", { ...fresh, category: "c".repeat(80) }],
    ...["not_a_question", "personal_data", "unclear"].map(
      (reason) =>
        [`a discard for ${reason}`, { outcome: "discard", reason }] as [
          string,
          Record<string, unknown>,
        ],
    ),
  ])("ai.triage accepts %s", (_label, value) => {
    expect(aiTriageResultSchema.safeParse(value).success).toBe(true);
  });

  it.each([
    ["an outcome outside the list", { outcome: "merge", item_id: ITEM_ID }],
    ["no outcome", { item_id: ITEM_ID }],
    ["a match without item id", { outcome: "match" }],
    ["a match with an item id that is not a UUID", { outcome: "match", item_id: "item-1" }],
    ["a match that also carries a question", { ...match, question: "Do you open on Saturdays?" }],
    ["a match that also carries a reason", { ...match, reason: "unclear" }],
    ["a new candidate without question", without(fresh, "question")],
    ["a new candidate without category", without(fresh, "category")],
    ["a new candidate with an empty question", { ...fresh, question: "" }],
    ["a new candidate with a question over the limit", { ...fresh, question: "q".repeat(501) }],
    ["a new candidate with an empty category", { ...fresh, category: "" }],
    ["a new candidate with a category over the limit", { ...fresh, category: "c".repeat(81) }],
    ["a new candidate that also carries an item id", { ...fresh, item_id: ITEM_ID }],
    ["a discard without reason", { outcome: "discard" }],
    ["a discard with a reason outside the list", { outcome: "discard", reason: "spam" }],
    ["a discard that also carries the text", { ...discard, text: "do you open on saturday" }],
    ["a result that is a string", "match"],
    ["nothing", undefined],
  ])("ai.triage refuses %s", (_label, value) => {
    expect(aiTriageResultSchema.safeParse(value).success).toBe(false);
  });

  it("each one fits the result of a done message", () => {
    for (const [kind, summary] of [
      ["ai.suggest_answer", suggestResult],
      ["ai.validate", consistent],
      ["ai.validate", withFindings],
      ["ai.triage", match],
      ["ai.triage", fresh],
      ["ai.triage", discard],
    ] as const) {
      const message = {
        request_id: REQUEST_ID,
        organization_id: ORGANIZATION_ID,
        kind,
        status: "done",
        result: summary,
      };
      expect(knowledgeResultSchema.safeParse(message).success, kind).toBe(true);
    }
  });
});

describe("knowledgeUsageSchema and usage on a result", () => {
  const usage: KnowledgeUsage = {
    input_tokens: 1200,
    output_tokens: 85,
    cost_usd_micros: 231,
    model: "openai/gpt-4o-mini",
  };
  const done = {
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind: "ai.triage",
    status: "done",
    result: { outcome: "match", item_id: ITEM_ID },
  };
  const failed = {
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind: "ai.validate",
    status: "failed",
    error: { code: "llm_invalid_output", message: KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output },
  };
  const acceptsResult = (value: unknown): boolean => knowledgeResultSchema.safeParse(value).success;

  it("usage: input_tokens, output_tokens, cost_usd_micros and model", () => {
    expect(knowledgeUsageSchema.parse(usage)).toEqual(usage);
    expect(Object.keys(knowledgeUsageSchema.shape)).toEqual([
      "input_tokens",
      "output_tokens",
      "cost_usd_micros",
      "model",
    ]);
  });

  it.each([
    ["no tokens at all", { input_tokens: 0, output_tokens: 0 }],
    ["a cost of 0", { cost_usd_micros: 0 }],
    ["no cost: the model is not in the price table", { cost_usd_micros: null }],
    ["a model name of 1 character", { model: "m" }],
    ["a model name at the limit", { model: "m".repeat(120) }],
  ])("usage accepts %s", (_label, over) => {
    expect(knowledgeUsageSchema.safeParse({ ...usage, ...over }).success).toBe(true);
  });

  it.each([
    ["negative input tokens", { input_tokens: -1 }],
    ["input tokens that are not an integer", { input_tokens: 1.5 }],
    ["input tokens that are null", { input_tokens: null }],
    ["negative output tokens", { output_tokens: -1 }],
    ["output tokens that are a string", { output_tokens: "85" }],
    ["a negative cost", { cost_usd_micros: -1 }],
    ["a cost that is not an integer", { cost_usd_micros: 0.5 }],
    ["an empty model name", { model: "" }],
    ["a model name over the limit", { model: "m".repeat(121) }],
    ["a model that is null", { model: null }],
    ["an unknown key", { total_tokens: 1285 }],
  ])("usage refuses %s", (_label, over) => {
    expect(knowledgeUsageSchema.safeParse({ ...usage, ...over }).success).toBe(false);
  });

  it.each(["input_tokens", "output_tokens", "cost_usd_micros", "model"])(
    "usage refuses a value without %s",
    (key) => {
      expect(knowledgeUsageSchema.safeParse(without(usage, key)).success).toBe(false);
    },
  );

  it("a done result carries usage when a model was called, and returns it as sent", () => {
    const sent = { ...done, usage };
    const parsed = knowledgeResultSchema.parse(sent);
    expect(parsed).toEqual(sent);

    const typed: KnowledgeResult = parsed;
    expect(typed.usage?.model).toBe("openai/gpt-4o-mini");
  });

  it("a failed result carries usage too: the model was called and answered out of the format", () => {
    const sent = { ...failed, usage: { ...usage, cost_usd_micros: null } };
    expect(knowledgeResultSchema.parse(sent)).toEqual(sent);
  });

  it("usage is optional on both statuses", () => {
    expect(acceptsResult(done)).toBe(true);
    expect(acceptsResult(failed)).toBe(true);
    expect(knowledgeResultSchema.parse(done)).not.toHaveProperty("usage");
  });

  it.each([
    ["a usage that is null", { ...done, usage: null }],
    ["a usage that is a number", { ...done, usage: 1285 }],
    ["a usage without model", { ...done, usage: without(usage, "model") }],
    ["a usage with an unknown key", { ...done, usage: { ...usage, total_tokens: 1285 } }],
    ["a usage with negative tokens", { ...failed, usage: { ...usage, output_tokens: -1 } }],
  ])("refuses a result with %s", (_label, value) => {
    expect(acceptsResult(value)).toBe(false);
  });

  it.each(["ai.suggest_answer", "ai.validate", "ai.triage"])(
    "accepts a failed result of %s with each code of the model",
    (kind) => {
      for (const code of ["llm_failed", "llm_invalid_output"] as const) {
        const message = {
          request_id: REQUEST_ID,
          organization_id: ORGANIZATION_ID,
          kind,
          status: "failed",
          error: { code, message: KNOWLEDGE_ERROR_MESSAGES[code] },
        };
        expect(acceptsResult(message), code).toBe(true);
      }
    },
  );
});
