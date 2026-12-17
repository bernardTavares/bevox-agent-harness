import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_AI_KINDS,
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH,
  KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS,
  KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS,
  KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH,
  KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS,
  KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH,
  KNOWLEDGE_AUDIT_CHAT_ROLES,
  KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH,
  KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS,
  KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS,
  KNOWLEDGE_AUDIT_FINDING_TYPES,
  KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS,
  KNOWLEDGE_AUDIT_FIX_KINDS,
  KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS,
  KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN,
  KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS,
  KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS,
  KNOWLEDGE_AUDIT_SEVERITIES,
  KNOWLEDGE_BATCH_KINDS,
  KNOWLEDGE_BATCH_QUEUE_DEFAULT,
  KNOWLEDGE_CATEGORY_MAX_LENGTH,
  KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
  KNOWLEDGE_ERROR_MESSAGES,
  KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_EXPECTATIONS,
  KNOWLEDGE_EVALUATE_HANDOFF_CAUSES,
  KNOWLEDGE_EVALUATE_MODES,
  KNOWLEDGE_EVALUATE_OUTCOMES,
  KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_SCORE_MAX,
  KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS,
  KNOWLEDGE_GENERATE_ITEM_WANT_MAX,
  KNOWLEDGE_GENERATE_ITEM_WANT_MIN,
  KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS,
  KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS,
  KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX,
  KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS,
  KNOWLEDGE_GENERATE_WANT_TOTAL_MAX,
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
  aiAuditChatMessageSchema,
  aiAuditChatPayloadSchema,
  aiAuditChatResultSchema,
  aiAuditFindingSchema,
  aiAuditFixSchema,
  aiAuditInReviewItemSchema,
  aiAuditItemRefSchema,
  aiAuditPayloadSchema,
  aiAuditResultSchema,
  aiEvaluateChangeSchema,
  aiEvaluatePayloadSchema,
  aiEvaluateQuestionSchema,
  aiEvaluateResultEntrySchema,
  aiEvaluateResultSchema,
  aiGenerateQuestionsItemSchema,
  aiGenerateQuestionsOffBaseSchema,
  aiGenerateQuestionsPayloadSchema,
  aiGenerateQuestionsResultSchema,
  aiGeneratedQuestionSchema,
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
  type AiAuditChatResult,
  type AiAuditFinding,
  type AiAuditFix,
  type AiAuditResult,
  type AiEvaluatePayload,
  type AiEvaluateResult,
  type AiEvaluateResultEntry,
  type AiGenerateQuestionsResult,
  type AiSuggestAnswerResult,
  type AiTriageResult,
  type AiValidateResult,
  type IndexDeleteResult,
  type IndexReconcileResult,
  type IndexUpsertResult,
  type KnowledgeBatchRequest,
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
      "ai.audit_chat",
      "ai.generate_questions",
      "ai.evaluate",
      "ai.audit",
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

// The two kinds of the batch queue (contract 1.5.0). Their payloads are here,
// before the tests of the envelope, which pair every kind with every payload.

const QUESTION_ID = "66666666-6666-4666-8666-666666666666";

function generateItem(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    item_id: ITEM_ID,
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm.",
    sensitive: false,
    want: 3,
    existing: ["When do you open?"],
    ...over,
  };
}

function offBase(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { want: 2, existing: ["Do you sell gift cards?"], ...over };
}

function generatePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { locale: "pt-BR", items: [generateItem()], off_base: offBase(), ...over };
}

/** `count` items of distinct ids, each asking for `want` questions. */
function itemsWanting(count: number, want: number): Record<string, unknown>[] {
  return itemIds(count).map((item_id) => generateItem({ item_id, want, existing: [] }));
}

function evaluateQuestion(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    question_id: QUESTION_ID,
    text: "When do you open?",
    expect: "answer",
    reference: "Monday to Friday, from 9 am to 6 pm.",
    item_id: ITEM_ID,
    ...over,
  };
}

/** A question the agent is expected to hand to a person: it has no reference. */
function handoffQuestion(over: Record<string, unknown> = {}): Record<string, unknown> {
  return evaluateQuestion({ expect: "handoff", reference: null, item_id: null, ...over });
}

function evaluateChange(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    item_id: ITEM_ID,
    version_id: VERSION_ID,
    question: "What are the opening hours?",
    answer: "Monday to Saturday, from 9 am to 6 pm.",
    keywords: ["hours", "opening"],
    category: "General",
    sensitive: false,
    ...over,
  };
}

function agentConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    system_prompt: "You are the assistant of a made-up clinic.",
    default_model: "openai/gpt-4o-mini",
    ...over,
  };
}

/** A set of agent profiles as a dispatch carries it. */
function agentProfiles(): Record<string, unknown> {
  return {
    agents: {
      attendant: {
        system_prompt: "You answer questions about a made-up clinic.",
        tools: ["search-faq", "request-human"],
        knowledge: { mode: "auto", on_no_match: "handoff" },
      },
    },
    routing: { default: "attendant", complaint: "human" },
  };
}

function fullPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: "full",
    locale: "pt-BR",
    agent_config: agentConfig(),
    questions: [evaluateQuestion()],
    ...over,
  };
}

function reviewPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...fullPayload(), mode: "review", changes: [evaluateChange()], ...over };
}

// The two kinds of the auditor (contract 1.6.0). Their payloads are here for
// the same reason.

const OTHER_ITEM_ID = "55555555-5555-4555-8555-555555555555";
const OTHER_VERSION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** `count` more distinct made-up UUIDs, none of them one of `itemIds`. */
function moreItemIds(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
}

/** A published item of an audit: the item and the version the backend holds as published. */
function publishedRef(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { item_id: ITEM_ID, version_id: VERSION_ID, ...over };
}

/** `count` published items of distinct ids. */
function publishedRefs(count: number): Record<string, unknown>[] {
  return itemIds(count).map((item_id) => publishedRef({ item_id }));
}

/** An item in review of an audit: it was never published, so it travels with its text. */
function inReviewItem(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    item_id: OTHER_ITEM_ID,
    version_id: OTHER_VERSION_ID,
    question: "Do you open on Saturdays?",
    answer: "Yes, on Saturdays from 9 am to 1 pm.",
    keywords: ["saturday", "hours"],
    category: "General",
    sensitive: false,
    ...over,
  };
}

/** `count` items in review of distinct ids, none of them one of `publishedRefs`. */
function inReviewItems(count: number): Record<string, unknown>[] {
  return moreItemIds(count).map((item_id) => inReviewItem({ item_id }));
}

function auditPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { locale: "pt-BR", published: [publishedRef()], in_review: [inReviewItem()], ...over };
}

/** One earlier message of a conversation with the auditor. */
function chatEntry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { role: "user", text: "Which items talk about Saturdays?", ...over };
}

function auditChatPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    locale: "pt-BR",
    message: "Do these two items say the same thing?",
    history: [
      chatEntry(),
      chatEntry({ role: "assistant", text: "Two items talk about Saturdays." }),
    ],
    item_ids: [ITEM_ID, OTHER_ITEM_ID],
    ...over,
  };
}

describe("knowledge queues: the kinds and limits of the tasks that call a model", () => {
  it("lists the index kinds, then the kinds that call a model", () => {
    expect(KNOWLEDGE_INDEX_KINDS).toEqual(["index.upsert", "index.delete", "index.reconcile"]);
    // The short ones (three of 1.4.0 and the conversation with the auditor,
    // 1.6.0), then the ones of the batch queue (two of 1.5.0 and the audit
    // report, 1.6.0).
    expect(KNOWLEDGE_AI_KINDS).toEqual([
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
      "ai.audit_chat",
      "ai.generate_questions",
      "ai.evaluate",
      "ai.audit",
    ]);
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
    "ai.audit_chat": auditChatPayload(),
    "ai.generate_questions": generatePayload(),
    "ai.evaluate": reviewPayload(),
    "ai.audit": auditPayload(),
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
    // The 7 kinds that call a model under the 9 other payloads, and the 3
    // index kinds under the 7 payloads of those kinds.
    expect(pairs).toHaveLength(84);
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
    [
      "an unknown key in a request of the batch queue",
      request("ai.evaluate", fullPayload(), { priority: 1 }),
    ],
    [
      "no payload in a request of the batch queue",
      without(request("ai.generate_questions", generatePayload()), "payload"),
    ],
    [
      "a request id that is not a UUID in a request of the batch queue",
      request("ai.generate_questions", generatePayload(), { request_id: "request-1" }),
    ],
    [
      "an unknown key in a request of the auditor",
      request("ai.audit", auditPayload(), { priority: 1 }),
    ],
    [
      "no payload in a request of the auditor",
      without(request("ai.audit_chat", auditChatPayload()), "payload"),
    ],
    [
      "an organization id that is not a UUID in a request of the auditor",
      request("ai.audit_chat", auditChatPayload(), { organization_id: "org-1" }),
    ],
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

// ---------------------------------------------------------------------------
// Test questions and evaluation rounds (contract 1.5.0)
// ---------------------------------------------------------------------------

describe("knowledge queues: the batch queue and the limits of its two kinds", () => {
  it("names the batch queue", () => {
    expect(KNOWLEDGE_BATCH_QUEUE_DEFAULT).toBe("bevox.knowledge.batch");
  });

  it("lists the kinds that travel on the batch queue: the last three that call a model", () => {
    // The two of 1.5.0, then the audit report (1.6.0).
    expect(KNOWLEDGE_BATCH_KINDS).toEqual(["ai.generate_questions", "ai.evaluate", "ai.audit"]);
    expect(KNOWLEDGE_AI_KINDS.slice(-KNOWLEDGE_BATCH_KINDS.length)).toEqual([
      ...KNOWLEDGE_BATCH_KINDS,
    ]);
    for (const kind of KNOWLEDGE_BATCH_KINDS) {
      expect(KNOWLEDGE_REQUEST_KINDS, kind).toContain(kind);
    }
  });

  it("lists the vocabularies of an evaluation round", () => {
    expect(KNOWLEDGE_EVALUATE_MODES).toEqual(["full", "review"]);
    expect(KNOWLEDGE_EVALUATE_EXPECTATIONS).toEqual(["answer", "handoff"]);
    expect(KNOWLEDGE_EVALUATE_OUTCOMES).toEqual(["answered", "handoff"]);
    expect(KNOWLEDGE_EVALUATE_HANDOFF_CAUSES).toEqual(["no_match", "sensitive"]);
  });

  it("keeps the limits of the two kinds as constants", () => {
    expect(KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS).toBe(100);
    expect(KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH).toBe(1500);
    expect(KNOWLEDGE_GENERATE_ITEM_WANT_MIN).toBe(1);
    expect(KNOWLEDGE_GENERATE_ITEM_WANT_MAX).toBe(8);
    expect(KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS).toBe(10);
    expect(KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX).toBe(30);
    expect(KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS).toBe(60);
    expect(KNOWLEDGE_GENERATE_WANT_TOTAL_MAX).toBe(300);
    expect(KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS).toBe(300);
    expect(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS).toBe(200);
    expect(KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH).toBe(4000);
    expect(KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS).toBe(50);
    expect(KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH).toBe(40);
    expect(KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS).toBe(200);
    expect(KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH).toBe(300);
    expect(KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH).toBe(2000);
    expect(KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS).toBe(20);
    expect(KNOWLEDGE_EVALUATE_SCORE_MAX).toBe(1);
  });

  it("a result has room for everything its request can ask for", () => {
    // Every question a generation request can ask for fits its result.
    expect(KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS).toBe(KNOWLEDGE_GENERATE_WANT_TOTAL_MAX);
    // One entry for each question of a round.
    expect(KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS).toBe(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS);
    // A reference is an answer, and a change carries one: the limit is the same.
    expect(KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH).toBe(KNOWLEDGE_ANSWER_MAX_LENGTH);
    // The answer of an item is cut for the generation: it is shorter than a whole one.
    expect(KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH).toBeLessThan(KNOWLEDGE_ANSWER_MAX_LENGTH);
  });
});

describe("knowledgeRequestSchema: ai.generate_questions", () => {
  const generate = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    request("ai.generate_questions", generatePayload(over));
  const withItem = (over: Record<string, unknown>): Record<string, unknown> =>
    generate({ items: [generateItem(over)] });
  const withOffBase = (over: Record<string, unknown>): Record<string, unknown> =>
    generate({ off_base: offBase(over) });

  it("accepts a valid request and returns it as sent", () => {
    const sent = generate();
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    // The kind narrows the payload for the code that handles the request.
    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "ai.generate_questions") {
      expect(typed.payload.items[0]?.want).toBe(3);
      expect(typed.payload.off_base.want).toBe(2);
    } else {
      expect.unreachable("the request was parsed as another kind");
    }
  });

  it.each([
    ["a locale of 2 characters", { locale: "en" }],
    ["a locale at the limit", { locale: "l".repeat(35) }],
    ["100 items", { items: itemsWanting(100, 1) }],
    // Only questions the base does not answer.
    ["no item, when questions outside the base are asked for", { items: [] }],
    // Only questions about the items.
    ["no question outside the base, when there are items", { off_base: offBase({ want: 0 }) }],
  ])("accepts %s", (_label, over) => {
    expect(accepts(generate(over))).toBe(true);
  });

  it.each([
    ["a question at the limit", { question: "q".repeat(500) }],
    ["an answer of 1 character", { answer: "a" }],
    ["an answer at the limit", { answer: "a".repeat(1500) }],
    ["a sensitive item", { sensitive: true }],
    ["1 question wanted", { want: 1 }],
    ["8 questions wanted", { want: 8 }],
    ["no existing question", { existing: [] }],
    ["10 existing questions", { existing: Array.from({ length: 10 }, (_, i) => `question ${i}`) }],
    ["an existing question at the limit", { existing: ["q".repeat(500)] }],
  ])("accepts an item with %s", (_label, over) => {
    expect(accepts(withItem(over))).toBe(true);
  });

  it.each([
    ["30 questions wanted", { want: 30 }],
    ["no existing question", { existing: [] }],
    ["60 existing questions", { existing: Array.from({ length: 60 }, (_, i) => `question ${i}`) }],
    ["an existing question at the limit", { existing: ["q".repeat(500)] }],
  ])("accepts questions outside the base with %s", (_label, over) => {
    expect(accepts(withOffBase(over))).toBe(true);
  });

  it.each([
    ["a locale of 1 character", { locale: "p" }],
    ["a locale over the limit", { locale: "l".repeat(36) }],
    ["a locale that is null", { locale: null }],
    ["101 items", { items: itemsWanting(101, 1) }],
    ["items that are not a list", { items: generateItem() }],
    ["an item that is a string", { items: ["What are the opening hours?"] }],
    ["off_base that is null", { off_base: null }],
    ["off_base that is a number", { off_base: 2 }],
    ["an unknown key", { instructions: "text" }],
  ])("refuses %s", (_label, over) => {
    expect(accepts(generate(over))).toBe(false);
  });

  it.each([
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["an empty question", { question: "" }],
    ["a question over the limit", { question: "q".repeat(501) }],
    ["an empty answer", { answer: "" }],
    ["an answer over the limit", { answer: "a".repeat(1501) }],
    ["an answer that is null", { answer: null }],
    ["sensitive as a string", { sensitive: "no" }],
    ["no question wanted", { want: 0 }],
    ["9 questions wanted", { want: 9 }],
    ["a want that is not an integer", { want: 2.5 }],
    ["a want that is a string", { want: "3" }],
    ["11 existing questions", { existing: Array.from({ length: 11 }, (_, i) => `question ${i}`) }],
    ["an empty existing question", { existing: [""] }],
    ["an existing question over the limit", { existing: ["q".repeat(501)] }],
    ["existing that is null", { existing: null }],
    ["an unknown key", { category: "General" }],
  ])("refuses an item with %s", (_label, over) => {
    expect(accepts(withItem(over))).toBe(false);
  });

  it.each([
    ["a negative want", { want: -1 }],
    ["31 questions wanted", { want: 31 }],
    ["a want that is not an integer", { want: 1.5 }],
    ["61 existing questions", { existing: Array.from({ length: 61 }, (_, i) => `question ${i}`) }],
    ["an empty existing question", { existing: [""] }],
    ["an existing question over the limit", { existing: ["q".repeat(501)] }],
    ["an unknown key", { item_id: ITEM_ID }],
  ])("refuses questions outside the base with %s", (_label, over) => {
    expect(accepts(withOffBase(over))).toBe(false);
  });

  it.each(["locale", "items", "off_base"])("refuses a payload without %s", (key) => {
    expect(accepts(request("ai.generate_questions", without(generatePayload(), key)))).toBe(false);
  });

  it.each(["item_id", "question", "answer", "sensitive", "want", "existing"])(
    "refuses an item without %s",
    (key) => {
      expect(accepts(generate({ items: [without(generateItem(), key)] }))).toBe(false);
    },
  );

  it.each(["want", "existing"])("refuses questions outside the base without %s", (key) => {
    expect(accepts(generate({ off_base: without(offBase(), key) }))).toBe(false);
  });

  it("refuses a request that asks for nothing: no item and no question outside the base", () => {
    expect(accepts(generate({ items: [], off_base: offBase({ want: 0 }) }))).toBe(false);
    expect(accepts(generate({ items: [], off_base: offBase({ want: 0, existing: [] }) }))).toBe(
      false,
    );
    // One question outside the base is a request.
    expect(accepts(generate({ items: [], off_base: offBase({ want: 1 }) }))).toBe(true);
  });

  it("accepts every want adding up to 300 and refuses 301", () => {
    // 34 items of 8 questions are 272.
    const items = itemsWanting(34, 8);
    expect(accepts(generate({ items, off_base: offBase({ want: 28 }) }))).toBe(true);
    expect(accepts(generate({ items, off_base: offBase({ want: 29 }) }))).toBe(false);
  });

  it("counts the items alone, and the questions outside the base on top of them", () => {
    // 100 items of 3 questions are 300: nothing is left for outside the base.
    expect(accepts(generate({ items: itemsWanting(100, 3), off_base: offBase({ want: 0 }) }))).toBe(
      true,
    );
    expect(accepts(generate({ items: itemsWanting(100, 3), off_base: offBase({ want: 1 }) }))).toBe(
      false,
    );
    // 38 items of 8 questions are 304.
    expect(accepts(generate({ items: itemsWanting(38, 8), off_base: offBase({ want: 0 }) }))).toBe(
      false,
    );
  });
});

describe("knowledgeRequestSchema: ai.evaluate", () => {
  const full = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    request("ai.evaluate", fullPayload(over));
  const review = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    request("ai.evaluate", reviewPayload(over));
  const withQuestion = (over: Record<string, unknown>): Record<string, unknown> =>
    full({ questions: [evaluateQuestion(over)] });
  const withChange = (over: Record<string, unknown>): Record<string, unknown> =>
    review({ changes: [evaluateChange(over)] });
  /** `count` questions of distinct ids. */
  const questions = (count: number): Record<string, unknown>[] =>
    itemIds(count).map((question_id) => evaluateQuestion({ question_id }));
  /** `count` changes of distinct items. */
  const changes = (count: number): Record<string, unknown>[] =>
    itemIds(count).map((item_id) => evaluateChange({ item_id }));

  it("accepts a full round and returns it as sent", () => {
    const sent = full();
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    // The kind narrows the payload, and the mode says whether there are changes.
    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "ai.evaluate" && typed.payload.mode === "full") {
      expect(typed.payload.questions[0]?.question_id).toBe(QUESTION_ID);
      expect(typed.payload).not.toHaveProperty("changes");
    } else {
      expect.unreachable("the request was parsed as another kind or mode");
    }
  });

  it("accepts a review round and returns it as sent", () => {
    const sent = review();
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "ai.evaluate" && typed.payload.mode === "review") {
      expect(typed.payload.changes[0]?.version_id).toBe(VERSION_ID);
    } else {
      expect.unreachable("the request was parsed as another kind or mode");
    }
  });

  it("has one shape for each mode, and only a review round carries changes", () => {
    expect(aiEvaluatePayloadSchema.options.map((option) => Object.keys(option.shape))).toEqual([
      ["mode", "locale", "agent_config", "questions"],
      ["mode", "locale", "agent_config", "questions", "changes"],
    ]);

    const payload: AiEvaluatePayload = aiEvaluatePayloadSchema.parse(reviewPayload());
    expect(payload.mode).toBe("review");
  });

  it.each([
    ["a full round with changes", full({ changes: [evaluateChange()] })],
    ["a full round with an empty list of changes", full({ changes: [] })],
    [
      "a review round with no changes key",
      request("ai.evaluate", { ...fullPayload(), mode: "review" }),
    ],
    ["a review round with an empty list of changes", review({ changes: [] })],
    ["a review round with changes that are null", review({ changes: null })],
    ["a mode outside the list", full({ mode: "partial" })],
    ["no mode", request("ai.evaluate", without(fullPayload(), "mode"))],
    ["a mode that is null", full({ mode: null })],
  ])("refuses %s", (_label, value) => {
    expect(accepts(value)).toBe(false);
  });

  it.each([
    ["a locale of 2 characters", { locale: "fr" }],
    ["a locale at the limit", { locale: "l".repeat(35) }],
    ["200 questions", { questions: questions(200) }],
    ["a question that expects a handoff", { questions: [handoffQuestion()] }],
    [
      "questions of both expectations",
      {
        questions: [
          evaluateQuestion(),
          handoffQuestion({ question_id: "77777777-7777-4777-8777-777777777777" }),
        ],
      },
    ],
    // Two questions may be about the same item: only the question id is one of a kind.
    ["two questions about the same item", { questions: questions(2) }],
  ])("accepts a round with %s", (_label, over) => {
    expect(accepts(full(over))).toBe(true);
    expect(accepts(review(over))).toBe(true);
  });

  it.each([
    ["a locale of 1 character", { locale: "p" }],
    ["a locale over the limit", { locale: "l".repeat(36) }],
    ["no question", { questions: [] }],
    ["201 questions", { questions: questions(201) }],
    ["questions that are not a list", { questions: evaluateQuestion() }],
    ["a question that is a string", { questions: ["When do you open?"] }],
    ["an unknown key", { organization_name: "text" }],
  ])("refuses a round with %s", (_label, over) => {
    expect(accepts(full(over))).toBe(false);
    expect(accepts(review(over))).toBe(false);
  });

  it.each(["locale", "agent_config", "questions"])("refuses a round without %s", (key) => {
    expect(accepts(request("ai.evaluate", without(fullPayload(), key)))).toBe(false);
    expect(accepts(request("ai.evaluate", without(reviewPayload(), key)))).toBe(false);
  });

  it.each([
    ["a text of 1 character", { text: "t" }],
    ["a text at the limit", { text: "t".repeat(500) }],
    ["a reference of 1 character", { reference: "r" }],
    ["a reference at the limit", { reference: "r".repeat(4000) }],
    // A question that is not about one item of the base.
    ["an answer expected and no item", { item_id: null }],
    // A question about an item that must end with a person: a sensitive one.
    ["a handoff expected and an item", { expect: "handoff", reference: null }],
  ])("accepts a question with %s", (_label, over) => {
    expect(accepts(withQuestion(over))).toBe(true);
  });

  it.each([
    ["a question id that is not a UUID", { question_id: "question-1" }],
    ["a question id that is a number", { question_id: 7 }],
    ["an empty text", { text: "" }],
    ["a text over the limit", { text: "t".repeat(501) }],
    ["an expectation outside the list", { expect: "refuse" }],
    ["an expectation that is null", { expect: null }],
    ["an empty reference", { reference: "" }],
    ["a reference over the limit", { reference: "r".repeat(4001) }],
    ["a reference that is a list", { reference: ["Monday to Friday."] }],
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["an unknown key", { category: "General" }],
  ])("refuses a question with %s", (_label, over) => {
    expect(accepts(withQuestion(over))).toBe(false);
  });

  it.each(["question_id", "text", "expect", "reference", "item_id"])(
    "refuses a question without %s",
    (key) => {
      expect(accepts(full({ questions: [without(evaluateQuestion(), key)] }))).toBe(false);
    },
  );

  it("a reference goes with an expected answer, and only with it", () => {
    // An answer is expected, and there is nothing to judge it against.
    expect(accepts(withQuestion({ expect: "answer", reference: null }))).toBe(false);
    // A handoff is expected, and yet there is a reference.
    expect(accepts(withQuestion({ expect: "handoff" }))).toBe(false);
    expect(
      aiEvaluateQuestionSchema.safeParse(evaluateQuestion({ expect: "handoff" })).success,
    ).toBe(false);
    expect(aiEvaluateQuestionSchema.safeParse(handoffQuestion()).success).toBe(true);
  });

  it("refuses the same question id twice", () => {
    const twice = [evaluateQuestion(), evaluateQuestion({ text: "At what time do you close?" })];
    expect(accepts(full({ questions: twice }))).toBe(false);
    expect(accepts(review({ questions: twice }))).toBe(false);
    // Among many, too.
    expect(accepts(full({ questions: [...questions(50), questions(50)[49]] }))).toBe(false);
  });

  it("two question ids that differ only in the case of their letters are the same id", () => {
    const lower = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const upper = lower.toUpperCase();
    expect(accepts(full({ questions: [evaluateQuestion({ question_id: lower })] }))).toBe(true);
    expect(accepts(full({ questions: [evaluateQuestion({ question_id: upper })] }))).toBe(true);
    expect(
      accepts(
        full({
          questions: [
            evaluateQuestion({ question_id: lower }),
            evaluateQuestion({ question_id: upper }),
          ],
        }),
      ),
    ).toBe(false);
  });

  it.each([
    ["a question at the limit", { question: "q".repeat(500) }],
    ["an answer of 1 character", { answer: "a" }],
    ["an answer at the limit", { answer: "a".repeat(4000) }],
    ["no keywords", { keywords: [] }],
    ["20 keywords", { keywords: Array.from({ length: 20 }, (_, i) => `keyword-${i}`) }],
    ["a keyword at the limit", { keywords: ["k".repeat(60)] }],
    ["no category", { category: null }],
    ["a category at the limit", { category: "c".repeat(80) }],
    ["a sensitive item", { sensitive: true }],
  ])("accepts a change with %s", (_label, over) => {
    expect(accepts(withChange(over))).toBe(true);
  });

  it("accepts 50 changes and refuses 51", () => {
    expect(accepts(review({ changes: changes(50) }))).toBe(true);
    expect(accepts(review({ changes: changes(51) }))).toBe(false);
  });

  it.each([
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["a version id that is not a UUID", { version_id: "v2" }],
    ["an empty question", { question: "" }],
    ["a question over the limit", { question: "q".repeat(501) }],
    ["an empty answer", { answer: "" }],
    ["an answer over the limit", { answer: "a".repeat(4001) }],
    // A change is content that could be published: it has an answer.
    ["an answer that is null", { answer: null }],
    ["21 keywords", { keywords: Array.from({ length: 21 }, (_, i) => `keyword-${i}`) }],
    ["an empty keyword", { keywords: [""] }],
    ["a keyword over the limit", { keywords: ["k".repeat(61)] }],
    ["an empty category", { category: "" }],
    ["a category over the limit", { category: "c".repeat(81) }],
    ["sensitive as a string", { sensitive: "no" }],
    // A round does not touch the search copy: a change carries no revision.
    ["a revision", { revision: 3 }],
    ["an unknown key", { locale: "pt-BR" }],
  ])("refuses a change with %s", (_label, over) => {
    expect(accepts(withChange(over))).toBe(false);
  });

  it.each(["item_id", "version_id", "question", "answer", "keywords", "category", "sensitive"])(
    "refuses a change without %s",
    (key) => {
      expect(accepts(review({ changes: [without(evaluateChange(), key)] }))).toBe(false);
    },
  );

  it("refuses two changes of the same item", () => {
    const twice = [
      evaluateChange(),
      evaluateChange({ version_id: "88888888-8888-4888-8888-888888888888" }),
    ];
    expect(accepts(review({ changes: twice }))).toBe(false);
    // The same version of two items is not for this schema to refuse.
    expect(
      accepts(
        review({
          changes: [
            evaluateChange(),
            evaluateChange({ item_id: "99999999-9999-4999-8999-999999999999" }),
          ],
        }),
      ),
    ).toBe(true);
  });

  describe("agent_config is the one of a dispatch", () => {
    const withConfig = (agent_config: unknown): Record<string, unknown> => full({ agent_config });

    it.each([
      ["a prompt and a model", agentConfig()],
      ["a prompt and no model", { system_prompt: "You are the assistant." }],
      ["a model with no provider", agentConfig({ default_model: "gpt-4o-mini" })],
      // An open object, as in a dispatch: nothing in it is required.
      ["nothing at all", {}],
      ["a key the contract does not list", agentConfig({ max_context_tokens: 4000 })],
      ["a set of agent profiles", agentConfig(agentProfiles())],
    ])("accepts %s", (_label, agent_config) => {
      const sent = withConfig(agent_config);
      // Kept as sent: the profiles are read when the round runs.
      expect(knowledgeRequestSchema.parse(sent)).toEqual(sent);
      expect(accepts(review({ agent_config }))).toBe(true);
    });

    it.each([
      ["a config that is null", null],
      ["a config that is a string", "You are the assistant."],
      ["a config that is a list", [agentConfig()]],
      ["a model of a provider outside the list", agentConfig({ default_model: "acme/model-1" })],
      ["a model with a character outside the policy", agentConfig({ default_model: "gpt 4o" })],
      ["a model that is not a string", agentConfig({ default_model: 4 })],
      ["a model over the limit", agentConfig({ default_model: "m".repeat(65) })],
      ["agents without routing", agentConfig({ agents: agentProfiles()["agents"] })],
      ["routing without agents", agentConfig({ routing: { default: "human" } })],
      [
        "a routing table that points to a profile that was not sent",
        agentConfig({ ...agentProfiles(), routing: { default: "seller" } }),
      ],
      [
        "a profile with an unknown key",
        agentConfig({
          agents: { attendant: { system_prompt: "You answer.", tools: [], temperature: 1 } },
          routing: { default: "attendant" },
        }),
      ],
      [
        "a profile named human",
        agentConfig({
          agents: { human: { system_prompt: "You answer.", tools: [] } },
          routing: { default: "human" },
        }),
      ],
    ])("refuses %s", (_label, agent_config) => {
      expect(accepts(withConfig(agent_config))).toBe(false);
      expect(accepts(review({ agent_config }))).toBe(false);
    });
  });
});

describe("the payload schemas of the batch queue on their own", () => {
  it("each one accepts its payload and refuses an unknown key", () => {
    expect(aiGenerateQuestionsPayloadSchema.safeParse(generatePayload()).success).toBe(true);
    expect(aiGenerateQuestionsPayloadSchema.safeParse(generatePayload({ extra: 1 })).success).toBe(
      false,
    );
    expect(aiGenerateQuestionsItemSchema.safeParse(generateItem()).success).toBe(true);
    expect(aiGenerateQuestionsItemSchema.safeParse(generateItem({ extra: 1 })).success).toBe(false);
    expect(aiGenerateQuestionsOffBaseSchema.safeParse(offBase()).success).toBe(true);
    expect(aiGenerateQuestionsOffBaseSchema.safeParse(offBase({ extra: 1 })).success).toBe(false);

    expect(aiEvaluatePayloadSchema.safeParse(fullPayload()).success).toBe(true);
    expect(aiEvaluatePayloadSchema.safeParse(fullPayload({ extra: 1 })).success).toBe(false);
    expect(aiEvaluatePayloadSchema.safeParse(reviewPayload()).success).toBe(true);
    expect(aiEvaluatePayloadSchema.safeParse(reviewPayload({ extra: 1 })).success).toBe(false);
    expect(aiEvaluateQuestionSchema.safeParse(evaluateQuestion()).success).toBe(true);
    expect(aiEvaluateQuestionSchema.safeParse(evaluateQuestion({ extra: 1 })).success).toBe(false);
    expect(aiEvaluateChangeSchema.safeParse(evaluateChange()).success).toBe(true);
    expect(aiEvaluateChangeSchema.safeParse(evaluateChange({ extra: 1 })).success).toBe(false);
  });

  it("each one lists its keys in the order of the contract", () => {
    expect(Object.keys(aiGenerateQuestionsPayloadSchema.shape)).toEqual([
      "locale",
      "items",
      "off_base",
    ]);
    expect(Object.keys(aiGenerateQuestionsItemSchema.shape)).toEqual([
      "item_id",
      "question",
      "answer",
      "sensitive",
      "want",
      "existing",
    ]);
    expect(Object.keys(aiGenerateQuestionsOffBaseSchema.shape)).toEqual(["want", "existing"]);
    expect(Object.keys(aiEvaluateQuestionSchema.shape)).toEqual([
      "question_id",
      "text",
      "expect",
      "reference",
      "item_id",
    ]);
    expect(Object.keys(aiEvaluateChangeSchema.shape)).toEqual([
      "item_id",
      "version_id",
      "question",
      "answer",
      "keywords",
      "category",
      "sensitive",
    ]);
  });

  it("a change is the content of an upsert without its revision", () => {
    expect(Object.keys(aiEvaluateChangeSchema.shape)).toEqual(
      Object.keys(indexUpsertPayloadSchema.shape).filter((key) => key !== "revision"),
    );
    const upsert = upsertPayload();
    expect(aiEvaluateChangeSchema.safeParse(without(upsert, "revision")).success).toBe(true);
    expect(aiEvaluateChangeSchema.safeParse(upsert).success).toBe(false);
  });

  it("a request of the batch queue is one of its two kinds", () => {
    const parsed = knowledgeRequestSchema.parse(request("ai.evaluate", fullPayload()));
    const batch = (KNOWLEDGE_BATCH_KINDS as readonly string[]).includes(parsed.kind);
    expect(batch).toBe(true);
    // The type of such a request, for the code that will run the two tasks.
    const typed = parsed as KnowledgeBatchRequest;
    expect(typed.kind === "ai.evaluate" ? typed.payload.mode : undefined).toBe("full");
  });
});

describe("the result of ai.generate_questions", () => {
  const result: AiGenerateQuestionsResult = {
    questions: [
      { text: "When do you open?", item_id: ITEM_ID },
      { text: "Do you sell gift cards?", item_id: null },
    ],
    dropped: 1,
  };
  const accepted = (value: unknown): boolean =>
    aiGenerateQuestionsResultSchema.safeParse(value).success;

  it("questions and dropped", () => {
    expect(aiGenerateQuestionsResultSchema.parse(result)).toEqual(result);
    expect(Object.keys(aiGenerateQuestionsResultSchema.shape)).toEqual(["questions", "dropped"]);
    expect(Object.keys(aiGeneratedQuestionSchema.shape)).toEqual(["text", "item_id"]);
  });

  it.each([
    // Everything the model wrote was left out.
    ["no question", { questions: [], dropped: 4 }],
    ["nothing dropped", { dropped: 0 }],
    ["a text of 1 character", { questions: [{ text: "t", item_id: ITEM_ID }] }],
    ["a text at the limit", { questions: [{ text: "t".repeat(500), item_id: null }] }],
    [
      "300 questions",
      { questions: itemIds(300).map((item_id) => ({ text: "When do you open?", item_id })) },
    ],
  ])("accepts %s", (_label, over) => {
    expect(accepted({ ...result, ...over })).toBe(true);
  });

  it.each([
    [
      "301 questions",
      { questions: itemIds(301).map((item_id) => ({ text: "When do you open?", item_id })) },
    ],
    ["questions that are not a list", { questions: "When do you open?" }],
    ["an empty text", { questions: [{ text: "", item_id: ITEM_ID }] }],
    ["a text over the limit", { questions: [{ text: "t".repeat(501), item_id: ITEM_ID }] }],
    ["an item id that is not a UUID", { questions: [{ text: "When do you open?", item_id: "x" }] }],
    ["a question without item id", { questions: [{ text: "When do you open?" }] }],
    ["a question without text", { questions: [{ item_id: ITEM_ID }] }],
    [
      "an unknown key in a question",
      { questions: [{ text: "When do you open?", item_id: null, score: 1 }] },
    ],
    ["a negative dropped", { dropped: -1 }],
    ["a dropped that is not an integer", { dropped: 1.5 }],
    ["a dropped that is null", { dropped: null }],
    ["an unknown key", { locale: "pt-BR" }],
  ])("refuses %s", (_label, over) => {
    expect(accepted({ ...result, ...over })).toBe(false);
  });

  it.each(["questions", "dropped"])("refuses a result without %s", (key) => {
    expect(accepted(without(result, key))).toBe(false);
  });
});

describe("the result of ai.evaluate", () => {
  // An answer a model judged against the reference.
  const answered: AiEvaluateResultEntry = {
    question_id: QUESTION_ID,
    evaluated: true,
    outcome: "answered",
    handoff_cause: null,
    passed: true,
    judged: true,
    reason: "The answer gives the same hours as the reference.",
    answer: "We open from Monday to Friday, from 9 am to 6 pm.",
    retrieved_item_ids: [ITEM_ID],
    reference_retrieved: true,
    best_score: 0.82,
  };
  // The search found nothing: the conversation would go to a person.
  const handoff: AiEvaluateResultEntry = {
    question_id: QUESTION_ID,
    evaluated: true,
    outcome: "handoff",
    handoff_cause: "no_match",
    passed: false,
    judged: false,
    reason: null,
    answer: null,
    retrieved_item_ids: [],
    reference_retrieved: false,
    best_score: null,
  };
  // A review round in which nothing changed for the question.
  const skipped: AiEvaluateResultEntry = {
    question_id: QUESTION_ID,
    evaluated: false,
    outcome: null,
    handoff_cause: null,
    passed: null,
    judged: false,
    reason: null,
    answer: null,
    retrieved_item_ids: [ITEM_ID],
    reference_retrieved: null,
    best_score: 0.4,
  };
  const result: AiEvaluateResult = {
    profile: "attendant",
    answer_model: "openai/gpt-4o-mini",
    judge_model: "openai/gpt-4o",
    results: [answered],
  };
  const entryAccepted = (value: unknown): boolean =>
    aiEvaluateResultEntrySchema.safeParse(value).success;
  const accepted = (value: unknown): boolean => aiEvaluateResultSchema.safeParse(value).success;

  it("profile, answer_model, judge_model and results", () => {
    expect(aiEvaluateResultSchema.parse(result)).toEqual(result);
    expect(Object.keys(aiEvaluateResultSchema.shape)).toEqual([
      "profile",
      "answer_model",
      "judge_model",
      "results",
    ]);
    expect(Object.keys(aiEvaluateResultEntrySchema.shape)).toEqual([
      "question_id",
      "evaluated",
      "outcome",
      "handoff_cause",
      "passed",
      "judged",
      "reason",
      "answer",
      "retrieved_item_ids",
      "reference_retrieved",
      "best_score",
    ]);
  });

  it.each([
    ["the defaults of the platform instead of a profile", { profile: null }],
    ["a profile name of 1 character", { profile: "a" }],
    ["a profile name at the limit", { profile: "p".repeat(40) }],
    ["an answer model at the limit", { answer_model: "m".repeat(120) }],
    // No answer was judged by a model.
    ["no judge model", { judge_model: null, results: [handoff] }],
    ["a judge model at the limit", { judge_model: "m".repeat(120) }],
    ["the three kinds of entry", { results: [answered, handoff, skipped] }],
    ["200 entries", { results: itemIds(200).map((question_id) => ({ ...answered, question_id })) }],
  ])("accepts %s", (_label, over) => {
    expect(accepted({ ...result, ...over })).toBe(true);
  });

  it.each([
    ["an empty profile name", { profile: "" }],
    ["a profile name over the limit", { profile: "p".repeat(41) }],
    ["an empty answer model", { answer_model: "" }],
    ["an answer model over the limit", { answer_model: "m".repeat(121) }],
    ["an answer model that is null", { answer_model: null }],
    ["an empty judge model", { judge_model: "" }],
    ["a judge model over the limit", { judge_model: "m".repeat(121) }],
    ["no entry", { results: [] }],
    ["201 entries", { results: itemIds(201).map((question_id) => ({ ...answered, question_id })) }],
    ["results that are not a list", { results: answered }],
    ["an entry that breaks a rule", { results: [{ ...answered, reason: null }] }],
    ["an unknown key", { mode: "full" }],
  ])("refuses %s", (_label, over) => {
    expect(accepted({ ...result, ...over })).toBe(false);
  });

  it.each(["profile", "answer_model", "judge_model", "results"])(
    "refuses a result without %s",
    (key) => {
      expect(accepted(without(result, key))).toBe(false);
    },
  );

  it("an entry: one for an answer, one for a handoff, one for a question left as it was", () => {
    expect(aiEvaluateResultEntrySchema.parse(answered)).toEqual(answered);
    expect(aiEvaluateResultEntrySchema.parse(handoff)).toEqual(handoff);
    expect(aiEvaluateResultEntrySchema.parse(skipped)).toEqual(skipped);
  });

  it.each([
    ["a reason of 1 character", { ...answered, reason: "r" }],
    ["a reason at the limit", { ...answered, reason: "r".repeat(300) }],
    ["an answer of 1 character", { ...answered, answer: "a" }],
    ["an answer at the limit", { ...answered, answer: "a".repeat(2000) }],
    ["no item retrieved", { ...answered, retrieved_item_ids: [], reference_retrieved: false }],
    ["20 items retrieved", { ...answered, retrieved_item_ids: itemIds(20) }],
    // The question is not about one item: there is no reference item to look for.
    ["nothing to say about the reference item", { ...answered, reference_retrieved: null }],
    ["a best score of 0", { ...answered, best_score: 0 }],
    ["a best score of 1", { ...answered, best_score: 1 }],
    ["no best score", { ...answered, best_score: null }],
    ["an answer that did not pass", { ...answered, passed: false }],
    // A handoff was expected and the agent answered: no model is needed to say it failed.
    ["an answer no model judged", { ...answered, passed: false, judged: false, reason: null }],
    ["a handoff for a sensitive item", { ...handoff, handoff_cause: "sensitive", passed: true }],
    [
      "a handoff that still says what the search found",
      { ...handoff, retrieved_item_ids: [ITEM_ID], reference_retrieved: true, best_score: 0.31 },
    ],
    [
      "a question left as it was, with nothing from the search",
      { ...skipped, retrieved_item_ids: [], best_score: null },
    ],
  ])("accepts an entry: %s", (_label, entry) => {
    expect(entryAccepted(entry)).toBe(true);
  });

  it.each([
    ["a question id that is not a UUID", { ...answered, question_id: "question-1" }],
    ["evaluated as a string", { ...answered, evaluated: "yes" }],
    ["an outcome outside the list", { ...answered, outcome: "refused" }],
    ["a handoff cause outside the list", { ...handoff, handoff_cause: "unavailable" }],
    ["passed as a string", { ...answered, passed: "yes" }],
    ["judged that is null", { ...answered, judged: null }],
    ["an empty reason", { ...answered, reason: "" }],
    ["a reason over the limit", { ...answered, reason: "r".repeat(301) }],
    ["an empty answer", { ...answered, answer: "" }],
    ["an answer over the limit", { ...answered, answer: "a".repeat(2001) }],
    ["21 items retrieved", { ...answered, retrieved_item_ids: itemIds(21) }],
    ["a retrieved item that is not a UUID", { ...answered, retrieved_item_ids: ["item-1"] }],
    ["retrieved items that are null", { ...answered, retrieved_item_ids: null }],
    ["reference_retrieved as a string", { ...answered, reference_retrieved: "yes" }],
    ["a negative best score", { ...answered, best_score: -0.01 }],
    ["a best score over 1", { ...answered, best_score: 1.01 }],
    ["a best score that is a string", { ...answered, best_score: "0.82" }],
    ["an unknown key", { ...answered, text: "When do you open?" }],
  ])("refuses an entry: %s", (_label, entry) => {
    expect(entryAccepted(entry)).toBe(false);
  });

  it.each(Object.keys(answered))("refuses an entry without %s", (key) => {
    expect(entryAccepted(without(answered, key))).toBe(false);
    expect(entryAccepted(without(skipped, key))).toBe(false);
  });

  describe("the rules of an entry", () => {
    it.each([
      ["an outcome", { outcome: "answered" }],
      ["a handoff cause", { handoff_cause: "no_match" }],
      ["a handoff with its cause", { outcome: "handoff", handoff_cause: "no_match" }],
      ["passed", { passed: true }],
      ["passed as false", { passed: false }],
      ["a reason", { reason: "Nothing changed." }],
      ["an answer", { answer: "We open from Monday to Friday." }],
      ["something about the reference item", { reference_retrieved: true }],
      ["something about the reference item, as false", { reference_retrieved: false }],
      ["judged", { judged: true }],
    ])("a question that was not evaluated carries no %s", (_label, over) => {
      expect(entryAccepted({ ...skipped, ...over })).toBe(false);
    });

    it("a question that was not evaluated may still say what the search found", () => {
      expect(entryAccepted({ ...skipped, retrieved_item_ids: itemIds(3), best_score: 0.9 })).toBe(
        true,
      );
    });

    it("an evaluated question has an outcome and passed or did not", () => {
      expect(entryAccepted({ ...answered, outcome: null })).toBe(false);
      expect(entryAccepted({ ...handoff, outcome: null, handoff_cause: null })).toBe(false);
      expect(entryAccepted({ ...answered, passed: null })).toBe(false);
      expect(entryAccepted({ ...handoff, passed: null })).toBe(false);
    });

    it("the cause of a handoff is there exactly when the outcome is a handoff", () => {
      // A handoff with no cause.
      expect(entryAccepted({ ...handoff, handoff_cause: null })).toBe(false);
      // An answer with the cause of a handoff.
      expect(entryAccepted({ ...answered, handoff_cause: "no_match" })).toBe(false);
      expect(entryAccepted({ ...answered, handoff_cause: "sensitive" })).toBe(false);
      for (const handoff_cause of KNOWLEDGE_EVALUATE_HANDOFF_CAUSES) {
        expect(entryAccepted({ ...handoff, handoff_cause }), handoff_cause).toBe(true);
      }
    });

    it("only an answer is judged, and a judged answer carries the reason and the answer", () => {
      // A handoff a model judged: there is no answer to judge.
      expect(
        entryAccepted({
          ...handoff,
          judged: true,
          reason: "There was nothing to judge.",
          answer: "We open from Monday to Friday.",
        }),
      ).toBe(false);
      // Judged, and the judge said nothing.
      expect(entryAccepted({ ...answered, reason: null })).toBe(false);
      // Judged, and the answer is not there.
      expect(entryAccepted({ ...answered, answer: null })).toBe(false);
    });

    it("the reason is of the judge: with no judge there is none", () => {
      expect(entryAccepted({ ...answered, judged: false })).toBe(false);
      expect(entryAccepted({ ...handoff, reason: "The search found nothing." })).toBe(false);
      expect(entryAccepted({ ...answered, judged: false, reason: null })).toBe(true);
    });
  });

  it("each result of the batch queue fits the result of a done message", () => {
    const generated: AiGenerateQuestionsResult = { questions: [], dropped: 0 };
    for (const [kind, summary] of [
      ["ai.generate_questions", generated],
      ["ai.evaluate", result],
      ["ai.evaluate", { ...result, profile: null, results: [answered, handoff, skipped] }],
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

  it.each(["ai.generate_questions", "ai.evaluate"] as const)(
    "a result of %s carries usage on both statuses, and every error code there is",
    (kind) => {
      const usage: KnowledgeUsage = {
        input_tokens: 48_000,
        output_tokens: 6_200,
        cost_usd_micros: 10_920,
        model: "openai/gpt-4o-mini",
      };
      const envelope = { request_id: REQUEST_ID, organization_id: ORGANIZATION_ID, kind };
      const done = {
        ...envelope,
        status: "done",
        result: kind === "ai.evaluate" ? result : { questions: [], dropped: 0 },
        usage,
      };
      expect(knowledgeResultSchema.parse(done)).toEqual(done);
      // No new error code came with the two kinds: they fail with the ones there were.
      for (const code of KNOWLEDGE_RESULT_ERROR_CODES) {
        const failed = {
          ...envelope,
          status: "failed",
          error: { code, message: KNOWLEDGE_ERROR_MESSAGES[code] },
          usage,
        };
        expect(knowledgeResultSchema.safeParse(failed).success, code).toBe(true);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// The auditor of the knowledge base (contract 1.6.0)
// ---------------------------------------------------------------------------

const THIRD_ITEM_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
/** An id that is of no item of a finding. */
const OUTSIDE_ITEM_ID = "99999999-9999-4999-8999-999999999999";
// Two ids that differ only in the case of their letters: the same UUID.
const LOWER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const UPPER_ID = LOWER_ID.toUpperCase();

/** The two items a finding is about, each at the version that was read. */
const findingItems = [
  { item_id: ITEM_ID, version_id: VERSION_ID },
  { item_id: OTHER_ITEM_ID, version_id: OTHER_VERSION_ID },
];
/** `count` items of distinct ids, as a finding names them. */
function findingRefs(count: number): { item_id: string; version_id: string }[] {
  return itemIds(count).map((item_id) => ({ item_id, version_id: VERSION_ID }));
}
// Invented content: two items of a made-up clinic that disagree.
const rewriteFix: AiAuditFix = {
  kind: "rewrite",
  item_id: OTHER_ITEM_ID,
  question: "Do you open on Saturdays?",
  answer: "No. We open from Monday to Friday, from 9 am to 6 pm.",
};
const mergeFix: AiAuditFix = {
  kind: "merge",
  keep_item_id: ITEM_ID,
  archive_item_ids: [OTHER_ITEM_ID],
  question: "What are the opening hours?",
  answer: "Monday to Friday, from 9 am to 6 pm. We are closed on weekends.",
};
const auditFinding: AiAuditFinding = {
  type: "contradiction",
  severity: "high",
  items: findingItems,
  explanation: "One item says the clinic opens on Saturdays and the other says it is closed.",
  fix: rewriteFix,
};

describe("knowledge queues: the kinds, vocabularies and limits of the auditor", () => {
  it("the report travels on the batch queue and the conversation is a short kind", () => {
    expect(KNOWLEDGE_BATCH_KINDS).toContain("ai.audit");
    expect(KNOWLEDGE_BATCH_KINDS).not.toContain("ai.audit_chat");
    // The short kinds are the ones that call a model and are not of the batch queue.
    const batch: readonly string[] = KNOWLEDGE_BATCH_KINDS;
    expect(KNOWLEDGE_AI_KINDS.filter((kind) => !batch.includes(kind))).toEqual([
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
      "ai.audit_chat",
    ]);
    const index: readonly string[] = KNOWLEDGE_INDEX_KINDS;
    for (const kind of ["ai.audit", "ai.audit_chat"] as const) {
      expect(KNOWLEDGE_AI_KINDS, kind).toContain(kind);
      expect(KNOWLEDGE_REQUEST_KINDS, kind).toContain(kind);
      expect(index, kind).not.toContain(kind);
    }
  });

  it("lists the vocabularies of a finding and of a conversation", () => {
    expect(KNOWLEDGE_AUDIT_FINDING_TYPES).toEqual(["contradiction", "overlap", "ambiguity"]);
    // The three `ai.validate` already has.
    expect(KNOWLEDGE_AUDIT_FINDING_TYPES).toEqual(KNOWLEDGE_VALIDATE_FINDING_TYPES);
    expect(KNOWLEDGE_AUDIT_SEVERITIES).toEqual(["high", "medium", "low"]);
    expect(KNOWLEDGE_AUDIT_FIX_KINDS).toEqual(["rewrite", "merge"]);
    expect(KNOWLEDGE_AUDIT_CHAT_ROLES).toEqual(["user", "assistant"]);
  });

  it("keeps the limits of the two kinds as constants", () => {
    expect(KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS).toBe(2000);
    expect(KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS).toBe(200);
    expect(KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN).toBe(2);
    expect(KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS).toBe(200);
    expect(KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS).toBe(2);
    expect(KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS).toBe(6);
    expect(KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH).toBe(500);
    expect(KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS).toBe(5);
    expect(KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH).toBe(1000);
    expect(KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS).toBe(20);
    expect(KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH).toBe(2000);
    expect(KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS).toBe(10);
    expect(KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH).toBe(2000);
    expect(KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS).toBe(20);
  });

  it("the limits fit each other", () => {
    // A merge keeps one item of the finding: it can archive every other one.
    expect(KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS).toBe(
      KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS - 1,
    );
    // An earlier message and an earlier answer both fit an entry of the history.
    expect(KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH).toBeGreaterThanOrEqual(
      KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH,
    );
    expect(KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH).toBeGreaterThanOrEqual(
      KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH,
    );
  });
});

describe("knowledgeRequestSchema: ai.audit", () => {
  const audit = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    request("ai.audit", auditPayload(over));
  // The other list carries 2 items, so only what is under test can refuse the request.
  const withPublished = (entry: unknown): Record<string, unknown> =>
    audit({ published: [entry], in_review: inReviewItems(2) });
  const withInReview = (over: Record<string, unknown>): Record<string, unknown> =>
    audit({ published: publishedRefs(2), in_review: [inReviewItem(over)] });

  it("accepts a valid request and returns it as sent", () => {
    const sent = audit();
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    // The kind narrows the payload for the code that handles the request.
    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "ai.audit") {
      expect(typed.payload.published[0]?.version_id).toBe(VERSION_ID);
      expect(typed.payload.in_review[0]?.answer).toBe("Yes, on Saturdays from 9 am to 1 pm.");
    } else {
      expect.unreachable("the request was parsed as another kind");
    }
  });

  it.each([
    ["a locale of 2 characters", { locale: "en" }],
    ["a locale at the limit", { locale: "l".repeat(35) }],
    // Nothing is in review. Two items may be at the same version id: only
    // the item id is one of a kind.
    ["two published items and none in review", { published: publishedRefs(2), in_review: [] }],
    // Nothing was published yet.
    ["two items in review and none published", { published: [], in_review: inReviewItems(2) }],
    ["2000 published items", { published: publishedRefs(2000), in_review: [] }],
    ["200 items in review", { published: [], in_review: inReviewItems(200) }],
    ["both lists at the limit", { published: publishedRefs(2000), in_review: inReviewItems(200) }],
  ])("accepts %s", (_label, over) => {
    expect(accepts(audit(over))).toBe(true);
  });

  it.each([
    ["a locale of 1 character", { locale: "p" }],
    ["a locale over the limit", { locale: "l".repeat(36) }],
    ["a locale that is null", { locale: null }],
    ["2001 published items", { published: publishedRefs(2001), in_review: [] }],
    ["201 items in review", { published: [], in_review: inReviewItems(201) }],
    ["published that is not a list", { published: publishedRef() }],
    ["published that is null", { published: null }],
    ["in_review that is not a list", { in_review: inReviewItem() }],
    ["in_review that is null", { in_review: null }],
    ["an unknown key", { instructions: "text" }],
  ])("refuses %s", (_label, over) => {
    expect(accepts(audit(over))).toBe(false);
  });

  it.each(["locale", "published", "in_review"])("refuses a payload without %s", (key) => {
    // Each list has 2 items of its own: what is refused is the missing key.
    const payload = auditPayload({ published: publishedRefs(2), in_review: inReviewItems(2) });
    expect(accepts(request("ai.audit", payload))).toBe(true);
    expect(accepts(request("ai.audit", without(payload, key)))).toBe(false);
  });

  it.each([
    ["its item id is not a UUID", publishedRef({ item_id: "item-1" })],
    ["its version id is not a UUID", publishedRef({ version_id: "v1" })],
    ["it has no item id", without(publishedRef(), "item_id")],
    ["it has no version id", without(publishedRef(), "version_id")],
    // The text of a published item is not sent: the harness reads it from its search copy.
    ["it carries a question", publishedRef({ question: "What are the opening hours?" })],
    // An audit does not touch the search copy: it carries no revision.
    ["it carries a revision", publishedRef({ revision: 3 })],
    ["it is a string", ITEM_ID],
  ])("refuses a published item when %s", (_label, entry) => {
    expect(accepts(withPublished(publishedRef()))).toBe(true);
    expect(accepts(withPublished(entry))).toBe(false);
  });

  it.each([
    ["a question of 1 character", { question: "q" }],
    ["a question at the limit", { question: "q".repeat(500) }],
    // A question customers asked that nobody answered yet.
    ["no answer yet", { answer: null }],
    ["an answer of 1 character", { answer: "a" }],
    ["an answer at the limit", { answer: "a".repeat(4000) }],
    ["no keywords", { keywords: [] }],
    ["20 keywords", { keywords: Array.from({ length: 20 }, (_, i) => `keyword-${i}`) }],
    ["a keyword at the limit", { keywords: ["k".repeat(60)] }],
    ["no category", { category: null }],
    ["a category at the limit", { category: "c".repeat(80) }],
    ["a sensitive item", { sensitive: true }],
  ])("accepts an item in review with %s", (_label, over) => {
    expect(accepts(withInReview(over))).toBe(true);
  });

  it.each([
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["a version id that is not a UUID", { version_id: "v2" }],
    ["an empty question", { question: "" }],
    ["a question over the limit", { question: "q".repeat(501) }],
    ["a question that is null", { question: null }],
    ["an empty answer", { answer: "" }],
    ["an answer over the limit", { answer: "a".repeat(4001) }],
    ["21 keywords", { keywords: Array.from({ length: 21 }, (_, i) => `keyword-${i}`) }],
    ["an empty keyword", { keywords: [""] }],
    ["a keyword over the limit", { keywords: ["k".repeat(61)] }],
    ["keywords that are null", { keywords: null }],
    ["an empty category", { category: "" }],
    ["a category over the limit", { category: "c".repeat(81) }],
    ["sensitive as a string", { sensitive: "no" }],
    // An audit does not touch the search copy: an item carries no revision.
    ["a revision", { revision: 3 }],
    ["an unknown key", { locale: "pt-BR" }],
  ])("refuses an item in review with %s", (_label, over) => {
    expect(accepts(withInReview(over))).toBe(false);
  });

  it.each(["item_id", "version_id", "question", "answer", "keywords", "category", "sensitive"])(
    "refuses an item in review without %s",
    (key) => {
      const in_review = [without(inReviewItem(), key)];
      expect(accepts(audit({ published: publishedRefs(2), in_review }))).toBe(false);
    },
  );

  it("refuses the same item twice in one list", () => {
    const publishedTwice = [publishedRef(), publishedRef({ version_id: OTHER_VERSION_ID })];
    expect(accepts(audit({ published: publishedTwice, in_review: inReviewItems(2) }))).toBe(false);
    const inReviewTwice = [inReviewItem(), inReviewItem({ question: "Are you open on weekends?" })];
    expect(accepts(audit({ published: publishedRefs(2), in_review: inReviewTwice }))).toBe(false);
    // Among many, too.
    expect(
      accepts(audit({ published: [...publishedRefs(50), publishedRefs(50)[49]], in_review: [] })),
    ).toBe(false);
    expect(
      accepts(audit({ published: [], in_review: [...inReviewItems(50), inReviewItems(50)[49]] })),
    ).toBe(false);
  });

  it("refuses an item that is in both lists", () => {
    // The item in review has the id of the published one.
    expect(accepts(audit({ in_review: [inReviewItem({ item_id: ITEM_ID })] }))).toBe(false);
    // Among many, too.
    const shared = itemIds(50)[49];
    expect(
      accepts(
        audit({
          published: publishedRefs(50),
          in_review: [...inReviewItems(50), inReviewItem({ item_id: shared })],
        }),
      ),
    ).toBe(false);
  });

  it("two item ids that differ only in the case of their letters are the same item", () => {
    const lower = publishedRef({ item_id: LOWER_ID });
    const upper = publishedRef({ item_id: UPPER_ID });
    // Each on its own is an id like any other.
    expect(accepts(audit({ published: [lower] }))).toBe(true);
    expect(accepts(audit({ published: [upper] }))).toBe(true);
    // Twice in one list.
    expect(accepts(audit({ published: [lower, upper], in_review: inReviewItems(2) }))).toBe(false);
    expect(
      accepts(
        audit({
          published: publishedRefs(2),
          in_review: [inReviewItem({ item_id: LOWER_ID }), inReviewItem({ item_id: UPPER_ID })],
        }),
      ),
    ).toBe(false);
    // In both lists.
    expect(
      accepts(audit({ published: [lower], in_review: [inReviewItem({ item_id: UPPER_ID })] })),
    ).toBe(false);
  });

  it("refuses an audit of fewer than 2 items: there is nothing to compare", () => {
    expect(accepts(audit({ published: [], in_review: [] }))).toBe(false);
    expect(accepts(audit({ published: [publishedRef()], in_review: [] }))).toBe(false);
    expect(accepts(audit({ published: [], in_review: [inReviewItem()] }))).toBe(false);
    // One of each list are two items.
    expect(accepts(audit({ published: [publishedRef()], in_review: [inReviewItem()] }))).toBe(true);
  });
});

describe("knowledgeRequestSchema: ai.audit_chat", () => {
  const chat = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    request("ai.audit_chat", auditChatPayload(over));
  const withEntry = (entry: unknown): Record<string, unknown> => chat({ history: [entry] });

  it("accepts a valid request and returns it as sent", () => {
    const sent = chat();
    const parsed = knowledgeRequestSchema.parse(sent);
    expect(parsed).toEqual(sent);

    // The kind narrows the payload for the code that handles the request.
    const typed: KnowledgeRequest = parsed;
    if (typed.kind === "ai.audit_chat") {
      expect(typed.payload.history[1]?.role).toBe("assistant");
      expect(typed.payload.item_ids).toEqual([ITEM_ID, OTHER_ITEM_ID]);
    } else {
      expect.unreachable("the request was parsed as another kind");
    }
  });

  it.each([
    ["a locale of 2 characters", { locale: "fr" }],
    ["a locale at the limit", { locale: "l".repeat(35) }],
    ["a message of 1 character", { message: "m" }],
    ["a message at the limit", { message: "m".repeat(1000) }],
    // The first message of a conversation.
    ["no history", { history: [] }],
    [
      "20 earlier messages",
      {
        history: Array.from({ length: 20 }, (_, i) =>
          chatEntry({ role: i % 2 === 0 ? "user" : "assistant" }),
        ),
      },
    ],
    // The person chose no item: the message is about the whole base.
    ["no item", { item_ids: [] }],
    ["10 items", { item_ids: itemIds(10) }],
  ])("accepts %s", (_label, over) => {
    expect(accepts(chat(over))).toBe(true);
  });

  it.each([
    ["a message of the person", { role: "user" }],
    ["an answer of the auditor", { role: "assistant" }],
    ["a text of 1 character", { text: "t" }],
    ["a text at the limit", { text: "t".repeat(2000) }],
  ])("accepts an earlier message: %s", (_label, over) => {
    expect(accepts(withEntry(chatEntry(over)))).toBe(true);
  });

  it.each([
    ["a locale of 1 character", { locale: "p" }],
    ["a locale over the limit", { locale: "l".repeat(36) }],
    ["an empty message", { message: "" }],
    ["a message over the limit", { message: "m".repeat(1001) }],
    ["a message that is null", { message: null }],
    ["a message that is a list", { message: ["Do these two items say the same thing?"] }],
    ["21 earlier messages", { history: Array.from({ length: 21 }, () => chatEntry()) }],
    ["a history that is not a list", { history: chatEntry() }],
    ["a history that is null", { history: null }],
    ["11 items", { item_ids: itemIds(11) }],
    ["an item id that is not a UUID", { item_ids: ["item-1"] }],
    ["item ids that are not a list", { item_ids: ITEM_ID }],
    ["item ids that are null", { item_ids: null }],
    ["an unknown key", { instructions: "text" }],
  ])("refuses %s", (_label, over) => {
    expect(accepts(chat(over))).toBe(false);
  });

  it.each([
    // The conversation has two voices: the person and the auditor.
    ["a role outside the list", chatEntry({ role: "system" })],
    ["a role that is null", chatEntry({ role: null })],
    ["an empty text", chatEntry({ text: "" })],
    ["a text over the limit", chatEntry({ text: "t".repeat(2001) })],
    ["a text that is null", chatEntry({ text: null })],
    ["no role", without(chatEntry(), "role")],
    ["no text", without(chatEntry(), "text")],
    ["an unknown key", chatEntry({ item_ids: [ITEM_ID] })],
    ["an entry that is a string", "Which items talk about Saturdays?"],
  ])("refuses an earlier message: %s", (_label, entry) => {
    expect(accepts(withEntry(entry))).toBe(false);
  });

  it.each(["locale", "message", "history", "item_ids"])("refuses a payload without %s", (key) => {
    expect(accepts(request("ai.audit_chat", without(auditChatPayload(), key)))).toBe(false);
  });

  it("refuses the same item id twice", () => {
    expect(accepts(chat({ item_ids: [ITEM_ID, ITEM_ID] }))).toBe(false);
    // Among more, too.
    expect(accepts(chat({ item_ids: [...itemIds(9), itemIds(9)[8]] }))).toBe(false);
    // Two ids that differ only in the case of their letters are the same id.
    expect(accepts(chat({ item_ids: [LOWER_ID] }))).toBe(true);
    expect(accepts(chat({ item_ids: [UPPER_ID] }))).toBe(true);
    expect(accepts(chat({ item_ids: [LOWER_ID, UPPER_ID] }))).toBe(false);
  });
});

describe("the payload schemas of the auditor on their own", () => {
  it("each one accepts its payload and refuses an unknown key", () => {
    expect(aiAuditPayloadSchema.safeParse(auditPayload()).success).toBe(true);
    expect(aiAuditPayloadSchema.safeParse(auditPayload({ extra: 1 })).success).toBe(false);
    expect(aiAuditItemRefSchema.safeParse(publishedRef()).success).toBe(true);
    expect(aiAuditItemRefSchema.safeParse(publishedRef({ extra: 1 })).success).toBe(false);
    expect(aiAuditInReviewItemSchema.safeParse(inReviewItem()).success).toBe(true);
    expect(aiAuditInReviewItemSchema.safeParse(inReviewItem({ extra: 1 })).success).toBe(false);

    expect(aiAuditChatPayloadSchema.safeParse(auditChatPayload()).success).toBe(true);
    expect(aiAuditChatPayloadSchema.safeParse(auditChatPayload({ extra: 1 })).success).toBe(false);
    expect(aiAuditChatMessageSchema.safeParse(chatEntry()).success).toBe(true);
    expect(aiAuditChatMessageSchema.safeParse(chatEntry({ extra: 1 })).success).toBe(false);
  });

  it("each one lists its keys in the order of the contract", () => {
    expect(Object.keys(aiAuditPayloadSchema.shape)).toEqual(["locale", "published", "in_review"]);
    expect(Object.keys(aiAuditItemRefSchema.shape)).toEqual(["item_id", "version_id"]);
    expect(Object.keys(aiAuditInReviewItemSchema.shape)).toEqual([
      "item_id",
      "version_id",
      "question",
      "answer",
      "keywords",
      "category",
      "sensitive",
    ]);
    expect(Object.keys(aiAuditChatPayloadSchema.shape)).toEqual([
      "locale",
      "message",
      "history",
      "item_ids",
    ]);
    expect(Object.keys(aiAuditChatMessageSchema.shape)).toEqual(["role", "text"]);
  });

  it("an item in review is the content of a pending change, with an answer that may be missing", () => {
    expect(Object.keys(aiAuditInReviewItemSchema.shape)).toEqual(
      Object.keys(aiEvaluateChangeSchema.shape),
    );
    const change = evaluateChange();
    expect(aiAuditInReviewItemSchema.safeParse(change).success).toBe(true);
    const unanswered = { ...change, answer: null };
    expect(aiAuditInReviewItemSchema.safeParse(unanswered).success).toBe(true);
    expect(aiEvaluateChangeSchema.safeParse(unanswered).success).toBe(false);
  });

  it("an audit is a request of the batch queue, and a message to the auditor is not", () => {
    const batch: readonly string[] = KNOWLEDGE_BATCH_KINDS;
    const audit = knowledgeRequestSchema.parse(request("ai.audit", auditPayload()));
    expect(batch.includes(audit.kind)).toBe(true);
    // The type of such a request, for the code that will run the task.
    const typed = audit as KnowledgeBatchRequest;
    expect(typed.kind === "ai.audit" ? typed.payload.published.length : undefined).toBe(1);

    const chat = knowledgeRequestSchema.parse(request("ai.audit_chat", auditChatPayload()));
    expect(batch.includes(chat.kind)).toBe(false);
  });
});

describe("a finding of the auditor", () => {
  const accepted = (value: unknown): boolean => aiAuditFindingSchema.safeParse(value).success;
  const fixAccepted = (value: unknown): boolean => aiAuditFixSchema.safeParse(value).success;
  const withFix = (fix: unknown): Record<string, unknown> => ({ ...auditFinding, fix });

  it("type, severity, items, explanation and fix", () => {
    expect(aiAuditFindingSchema.parse(auditFinding)).toEqual(auditFinding);
    expect(Object.keys(aiAuditFindingSchema.shape)).toEqual([
      "type",
      "severity",
      "items",
      "explanation",
      "fix",
    ]);
  });

  it("a fix has one shape for each kind", () => {
    expect(aiAuditFixSchema.parse(rewriteFix)).toEqual(rewriteFix);
    expect(aiAuditFixSchema.parse(mergeFix)).toEqual(mergeFix);
    expect(aiAuditFixSchema.options.map((option) => Object.keys(option.shape))).toEqual([
      ["kind", "item_id", "question", "answer"],
      ["kind", "keep_item_id", "archive_item_ids", "question", "answer"],
    ]);

    // The kind says which fields are there.
    const typed: AiAuditFix = aiAuditFixSchema.parse(mergeFix);
    if (typed.kind === "merge") {
      expect(typed.archive_item_ids).toEqual([OTHER_ITEM_ID]);
    } else {
      expect.unreachable("the fix was parsed as another kind");
    }
  });

  it.each([
    ...KNOWLEDGE_AUDIT_FINDING_TYPES.map(
      (type) => [`the type ${type}`, { type }] as [string, Record<string, unknown>],
    ),
    ...KNOWLEDGE_AUDIT_SEVERITIES.map(
      (severity) => [`the severity ${severity}`, { severity }] as [string, Record<string, unknown>],
    ),
    ["2 items", { items: findingRefs(2), fix: null }],
    ["6 items", { items: findingRefs(6), fix: null }],
    ["an explanation of 1 character", { explanation: "e" }],
    ["an explanation at the limit", { explanation: "e".repeat(500) }],
    // A problem with nothing to propose for it.
    ["no fix", { fix: null }],
    ["a fix that rewrites one item", { fix: rewriteFix }],
    ["a fix that merges the items", { fix: mergeFix }],
  ])("accepts %s", (_label, over) => {
    expect(accepted({ ...auditFinding, ...over })).toBe(true);
  });

  it.each([
    ["a type outside the list", { type: "typo" }],
    ["a type that is null", { type: null }],
    ["a severity outside the list", { severity: "critical" }],
    ["a severity that is null", { severity: null }],
    ["no item", { items: [], fix: null }],
    // A finding is between items: one item alone disagrees with nothing.
    ["one item", { items: findingRefs(1), fix: null }],
    ["7 items", { items: findingRefs(7), fix: null }],
    ["items that are not a list", { items: findingItems[0], fix: null }],
    [
      "an item with an id that is not a UUID",
      { items: [findingItems[0], { item_id: "item-2", version_id: VERSION_ID }], fix: null },
    ],
    [
      "an item with a version id that is not a UUID",
      { items: [findingItems[0], { item_id: OTHER_ITEM_ID, version_id: "v2" }], fix: null },
    ],
    ["an item with no version id", { items: [findingItems[0], { item_id: OTHER_ITEM_ID }] }],
    [
      "an unknown key in an item",
      { items: [findingItems[0], { ...findingItems[1], question: "Do you open on Saturdays?" }] },
    ],
    ["an empty explanation", { explanation: "" }],
    ["an explanation over the limit", { explanation: "e".repeat(501) }],
    ["an explanation that is null", { explanation: null }],
    ["a fix that is a string", { fix: "rewrite" }],
    ["an unknown key", { item_id: ITEM_ID }],
  ])("refuses %s", (_label, over) => {
    expect(accepted({ ...auditFinding, ...over })).toBe(false);
  });

  it.each(["type", "severity", "items", "explanation", "fix"])(
    "refuses a finding without %s",
    (key) => {
      expect(accepted(without(auditFinding, key))).toBe(false);
    },
  );

  it("refuses the same item twice", () => {
    const twice = [findingItems[0], { ...findingItems[0], version_id: OTHER_VERSION_ID }];
    expect(accepted({ ...auditFinding, items: twice, fix: null })).toBe(false);
    // Among more, too.
    expect(
      accepted({ ...auditFinding, items: [...findingRefs(5), findingRefs(5)[4]], fix: null }),
    ).toBe(false);
    // Two ids that differ only in the case of their letters are the same item.
    const inBothCases = [
      { item_id: LOWER_ID, version_id: VERSION_ID },
      { item_id: UPPER_ID, version_id: VERSION_ID },
    ];
    expect(accepted({ ...auditFinding, items: inBothCases, fix: null })).toBe(false);
  });

  it.each([
    ["a rewrite with a question of 1 character", { ...rewriteFix, question: "q" }],
    ["a rewrite with a question at the limit", { ...rewriteFix, question: "q".repeat(500) }],
    ["a rewrite with an answer of 1 character", { ...rewriteFix, answer: "a" }],
    ["a rewrite with an answer at the limit", { ...rewriteFix, answer: "a".repeat(4000) }],
    ["a merge with a question of 1 character", { ...mergeFix, question: "q" }],
    ["a merge with a question at the limit", { ...mergeFix, question: "q".repeat(500) }],
    ["a merge with an answer of 1 character", { ...mergeFix, answer: "a" }],
    ["a merge with an answer at the limit", { ...mergeFix, answer: "a".repeat(4000) }],
  ])("accepts a fix: %s", (_label, fix) => {
    expect(fixAccepted(fix)).toBe(true);
    expect(accepted(withFix(fix))).toBe(true);
  });

  it("accepts a merge that archives 1 item and one that archives 5, and refuses 6", () => {
    const items = findingRefs(6);
    const [keep_item_id, ...others] = items.map((entry) => entry.item_id);
    const archiving = (count: number): Record<string, unknown> => ({
      ...mergeFix,
      keep_item_id,
      archive_item_ids: others.slice(0, count),
    });
    expect(accepted({ ...auditFinding, items, fix: archiving(1) })).toBe(true);
    // The item that stays and every other item of the largest finding.
    expect(accepted({ ...auditFinding, items, fix: archiving(5) })).toBe(true);
    // One more than a finding can have beside the item that stays.
    expect(fixAccepted({ ...mergeFix, archive_item_ids: itemIds(5) })).toBe(true);
    expect(fixAccepted({ ...mergeFix, archive_item_ids: itemIds(6) })).toBe(false);
  });

  it.each([
    ["a kind outside the list", { ...rewriteFix, kind: "delete" }],
    ["no kind", without(rewriteFix, "kind")],
    // The new text of an item is whole: a question and an answer.
    ["a rewrite with an answer that is null", { ...rewriteFix, answer: null }],
    ["a rewrite with an empty question", { ...rewriteFix, question: "" }],
    ["a rewrite with a question over the limit", { ...rewriteFix, question: "q".repeat(501) }],
    ["a rewrite with an empty answer", { ...rewriteFix, answer: "" }],
    ["a rewrite with an answer over the limit", { ...rewriteFix, answer: "a".repeat(4001) }],
    ["a rewrite with an item id that is not a UUID", { ...rewriteFix, item_id: "item-1" }],
    ["a rewrite without item id", without(rewriteFix, "item_id")],
    ["a rewrite without question", without(rewriteFix, "question")],
    ["a rewrite without answer", without(rewriteFix, "answer")],
    ["a rewrite that also names an item to keep", { ...rewriteFix, keep_item_id: ITEM_ID }],
    ["a rewrite with an unknown key", { ...rewriteFix, keywords: ["hours"] }],
    ["a merge with an answer that is null", { ...mergeFix, answer: null }],
    ["a merge with an empty question", { ...mergeFix, question: "" }],
    ["a merge with a question over the limit", { ...mergeFix, question: "q".repeat(501) }],
    ["a merge with an empty answer", { ...mergeFix, answer: "" }],
    ["a merge with an answer over the limit", { ...mergeFix, answer: "a".repeat(4001) }],
    ["a merge with a kept item id that is not a UUID", { ...mergeFix, keep_item_id: "item-1" }],
    ["a merge that archives nothing", { ...mergeFix, archive_item_ids: [] }],
    ["a merge with an archived id that is not a UUID", { ...mergeFix, archive_item_ids: ["x"] }],
    ["a merge with archived ids that are not a list", { ...mergeFix, archive_item_ids: ITEM_ID }],
    ["a merge without keep_item_id", without(mergeFix, "keep_item_id")],
    ["a merge without archive_item_ids", without(mergeFix, "archive_item_ids")],
    ["a merge without question", without(mergeFix, "question")],
    ["a merge without answer", without(mergeFix, "answer")],
    ["a merge that also names an item to rewrite", { ...mergeFix, item_id: OTHER_ITEM_ID }],
    ["a merge with an unknown key", { ...mergeFix, category: "General" }],
    ["a fix that is a list", [rewriteFix]],
  ])("refuses a fix: %s", (_label, fix) => {
    expect(fixAccepted(fix)).toBe(false);
    expect(accepted(withFix(fix))).toBe(false);
  });

  describe("the rules of a fix", () => {
    const threeItems = [...findingItems, { item_id: THIRD_ITEM_ID, version_id: VERSION_ID }];

    it("a rewrite is of one of the items of the finding", () => {
      expect(accepted(withFix({ ...rewriteFix, item_id: ITEM_ID }))).toBe(true);
      expect(accepted(withFix({ ...rewriteFix, item_id: OTHER_ITEM_ID }))).toBe(true);
      expect(accepted(withFix({ ...rewriteFix, item_id: OUTSIDE_ITEM_ID }))).toBe(false);
      // On its own the fix is valid: the rule is of the finding that carries it.
      expect(fixAccepted({ ...rewriteFix, item_id: OUTSIDE_ITEM_ID })).toBe(true);
    });

    it("a merge keeps one of the items of the finding and archives others of it", () => {
      expect(accepted(withFix({ ...mergeFix, keep_item_id: OUTSIDE_ITEM_ID }))).toBe(false);
      expect(accepted(withFix({ ...mergeFix, archive_item_ids: [OUTSIDE_ITEM_ID] }))).toBe(false);
      // One archived item of the finding and one that is not of it.
      const archiving = (archive_item_ids: string[]): Record<string, unknown> => ({
        ...auditFinding,
        items: threeItems,
        fix: { ...mergeFix, archive_item_ids },
      });
      expect(accepted(archiving([OTHER_ITEM_ID, THIRD_ITEM_ID]))).toBe(true);
      expect(accepted(archiving([OTHER_ITEM_ID, OUTSIDE_ITEM_ID]))).toBe(false);
      // A merge need not touch every item of the finding.
      expect(accepted(archiving([THIRD_ITEM_ID]))).toBe(true);
      // On its own the fix is valid: the rule is of the finding that carries it.
      expect(fixAccepted({ ...mergeFix, keep_item_id: OUTSIDE_ITEM_ID })).toBe(true);
    });

    it("the item a merge keeps is not one it archives", () => {
      const alone = { ...mergeFix, archive_item_ids: [ITEM_ID] };
      expect(fixAccepted(alone)).toBe(false);
      expect(accepted(withFix(alone))).toBe(false);
      const amongOthers = { ...mergeFix, archive_item_ids: [OTHER_ITEM_ID, ITEM_ID] };
      expect(fixAccepted(amongOthers)).toBe(false);
      expect(accepted(withFix(amongOthers))).toBe(false);
    });

    it("a merge does not archive the same item twice", () => {
      const twice = { ...mergeFix, archive_item_ids: [OTHER_ITEM_ID, OTHER_ITEM_ID] };
      expect(fixAccepted(twice)).toBe(false);
      expect(accepted(withFix(twice))).toBe(false);
    });

    it("two ids that differ only in the case of their letters are the same item", () => {
      const items = [{ item_id: LOWER_ID, version_id: VERSION_ID }, findingItems[1]];
      // The fix names an item of the finding in other letters: it is that item.
      expect(accepted({ ...auditFinding, items, fix: { ...rewriteFix, item_id: UPPER_ID } })).toBe(
        true,
      );
      expect(
        accepted({ ...auditFinding, items, fix: { ...mergeFix, keep_item_id: UPPER_ID } }),
      ).toBe(true);
      // Kept and archived at once.
      expect(
        fixAccepted({ ...mergeFix, keep_item_id: LOWER_ID, archive_item_ids: [UPPER_ID] }),
      ).toBe(false);
      // Archived twice.
      expect(fixAccepted({ ...mergeFix, archive_item_ids: [LOWER_ID, UPPER_ID] })).toBe(false);
    });
  });
});

describe("the result of ai.audit", () => {
  const result: AiAuditResult = {
    audited: 42,
    skipped: 1,
    groups: 9,
    groups_left_out: 0,
    findings: [auditFinding, { ...auditFinding, type: "overlap", severity: "low", fix: mergeFix }],
    findings_left_out: 0,
  };
  const accepted = (value: unknown): boolean => aiAuditResultSchema.safeParse(value).success;

  it("audited, skipped, groups, groups_left_out, findings and findings_left_out", () => {
    expect(aiAuditResultSchema.parse(result)).toEqual(result);
    expect(Object.keys(aiAuditResultSchema.shape)).toEqual([
      "audited",
      "skipped",
      "groups",
      "groups_left_out",
      "findings",
      "findings_left_out",
    ]);
  });

  it.each(["audited", "skipped", "groups", "groups_left_out", "findings_left_out"])(
    "%s is a count: an integer, 0 or more",
    (key) => {
      expect(accepted({ ...result, [key]: 0 })).toBe(true);
      expect(accepted({ ...result, [key]: 1_000_000 })).toBe(true);
      expect(accepted({ ...result, [key]: -1 })).toBe(false);
      expect(accepted({ ...result, [key]: 1.5 })).toBe(false);
      expect(accepted({ ...result, [key]: "3" })).toBe(false);
      expect(accepted({ ...result, [key]: null })).toBe(false);
    },
  );

  it.each([
    // The base has no problem between its items.
    ["no finding", { findings: [] }],
    ["200 findings", { findings: Array.from({ length: 200 }, () => auditFinding) }],
    [
      "findings and groups that were left out",
      { groups: 40, groups_left_out: 12, findings_left_out: 35 },
    ],
    [
      "a report that read nothing: no published item was in the copy",
      { audited: 0, skipped: 2, groups: 0, groups_left_out: 0, findings: [], findings_left_out: 0 },
    ],
  ])("accepts %s", (_label, over) => {
    expect(accepted({ ...result, ...over })).toBe(true);
  });

  it.each([
    ["201 findings", { findings: Array.from({ length: 201 }, () => auditFinding) }],
    ["findings that are not a list", { findings: auditFinding }],
    ["findings that are null", { findings: null }],
    ["a finding that breaks a rule", { findings: [{ ...auditFinding, items: findingRefs(1) }] }],
    ["an unknown key in a finding", { findings: [{ ...auditFinding, item_id: ITEM_ID }] }],
    ["an unknown key", { locale: "pt-BR" }],
  ])("refuses %s", (_label, over) => {
    expect(accepted({ ...result, ...over })).toBe(false);
  });

  it.each(Object.keys(result))("refuses a result without %s", (key) => {
    expect(accepted(without(result, key))).toBe(false);
  });
});

describe("the result of ai.audit_chat", () => {
  const result: AiAuditChatResult = {
    answer: "Yes: the two items disagree about Saturdays.",
    cited_item_ids: [ITEM_ID, OTHER_ITEM_ID],
    proposal: auditFinding,
  };
  const accepted = (value: unknown): boolean => aiAuditChatResultSchema.safeParse(value).success;

  it("answer, cited_item_ids and proposal", () => {
    expect(aiAuditChatResultSchema.parse(result)).toEqual(result);
    expect(Object.keys(aiAuditChatResultSchema.shape)).toEqual([
      "answer",
      "cited_item_ids",
      "proposal",
    ]);
  });

  it.each([
    ["an answer of 1 character", { answer: "a" }],
    ["an answer at the limit", { answer: "a".repeat(2000) }],
    // An answer about the base as a whole.
    ["no cited item", { cited_item_ids: [] }],
    ["20 cited items", { cited_item_ids: itemIds(20) }],
    // An answer with nothing to propose.
    ["no proposal", { proposal: null }],
    ["a proposal with no fix", { proposal: { ...auditFinding, fix: null } }],
    ["a proposal that merges the items", { proposal: { ...auditFinding, fix: mergeFix } }],
  ])("accepts %s", (_label, over) => {
    expect(accepted({ ...result, ...over })).toBe(true);
  });

  it.each([
    ["an empty answer", { answer: "" }],
    ["an answer over the limit", { answer: "a".repeat(2001) }],
    ["an answer that is null", { answer: null }],
    ["21 cited items", { cited_item_ids: itemIds(21) }],
    ["a cited item that is not a UUID", { cited_item_ids: ["item-1"] }],
    ["cited items that are not a list", { cited_item_ids: ITEM_ID }],
    ["cited items that are null", { cited_item_ids: null }],
    ["the same cited item twice", { cited_item_ids: [ITEM_ID, ITEM_ID] }],
    // Two ids that differ only in the case of their letters are the same item.
    ["a cited item twice, in other letters", { cited_item_ids: [LOWER_ID, UPPER_ID] }],
    // A proposal is a finding, with every rule of one.
    ["a proposal about one item", { proposal: { ...auditFinding, items: findingRefs(1) } }],
    [
      "a proposal whose fix names an item it is not about",
      { proposal: { ...auditFinding, fix: { ...rewriteFix, item_id: OUTSIDE_ITEM_ID } } },
    ],
    ["an unknown key in the proposal", { proposal: { ...auditFinding, item_id: ITEM_ID } }],
    ["a proposal that is a list", { proposal: [auditFinding] }],
    ["an unknown key", { message: "Do these two items say the same thing?" }],
  ])("refuses %s", (_label, over) => {
    expect(accepted({ ...result, ...over })).toBe(false);
  });

  it.each(["answer", "cited_item_ids", "proposal"])("refuses a result without %s", (key) => {
    expect(accepted(without(result, key))).toBe(false);
  });

  /** A report of one group of two items, with one finding. */
  const report: AiAuditResult = {
    audited: 2,
    skipped: 0,
    groups: 1,
    groups_left_out: 0,
    findings: [auditFinding],
    findings_left_out: 0,
  };

  it("each result of the auditor fits the result of a done message", () => {
    for (const [kind, summary] of [
      ["ai.audit", report],
      ["ai.audit", { ...report, findings: [] }],
      ["ai.audit_chat", result],
      ["ai.audit_chat", { ...result, cited_item_ids: [], proposal: null }],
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

  it.each(["ai.audit", "ai.audit_chat"] as const)(
    "a result of %s carries usage on both statuses, and every error code there is",
    (kind) => {
      const usage: KnowledgeUsage = {
        input_tokens: 9_400,
        output_tokens: 1_150,
        cost_usd_micros: 2_100,
        model: "openai/gpt-4o-mini",
      };
      const envelope = { request_id: REQUEST_ID, organization_id: ORGANIZATION_ID, kind };
      const done = {
        ...envelope,
        status: "done",
        result: kind === "ai.audit" ? report : result,
        usage,
      };
      expect(knowledgeResultSchema.parse(done)).toEqual(done);
      // No new error code came with the two kinds: they fail with the ones there were.
      for (const code of KNOWLEDGE_RESULT_ERROR_CODES) {
        const failed = {
          ...envelope,
          status: "failed",
          error: { code, message: KNOWLEDGE_ERROR_MESSAGES[code] },
          usage,
        };
        expect(knowledgeResultSchema.safeParse(failed).success, code).toBe(true);
      }
    },
  );
});
