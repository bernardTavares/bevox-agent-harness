import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_CATEGORY_MAX_LENGTH,
  KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
  KNOWLEDGE_KEYWORD_MAX_LENGTH,
  KNOWLEDGE_KEYWORDS_MAX_ITEMS,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS,
  KNOWLEDGE_REQUEST_KINDS,
  KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
  KNOWLEDGE_RESULT_ERROR_CODES,
  KNOWLEDGE_RESULT_STATUSES,
  KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
  indexDeletePayloadSchema,
  indexReconcilePayloadSchema,
  indexUpsertPayloadSchema,
  knowledgeRequestSchema,
  knowledgeResultSchema,
  type KnowledgeRequest,
  type KnowledgeResult,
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
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm.",
    keywords: ["hours", "opening"],
    category: "General",
    sensitive: false,
    ...over,
  };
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
    expect(KNOWLEDGE_REQUEST_KINDS).toEqual(["index.upsert", "index.delete", "index.reconcile"]);
    expect(KNOWLEDGE_RESULT_STATUSES).toEqual(["done", "failed"]);
    expect(KNOWLEDGE_RESULT_ERROR_CODES).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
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
  ])("refuses %s", (_label, over) => {
    expect(accepts(request("index.upsert", upsertPayload(over)))).toBe(false);
  });

  it.each(["item_id", "version_id", "question", "answer", "keywords", "category", "sensitive"])(
    "refuses a payload without %s",
    (key) => {
      expect(accepts(request("index.upsert", without(upsertPayload(), key)))).toBe(false);
    },
  );
});

describe("knowledgeRequestSchema: index.delete", () => {
  it("accepts a valid request and returns it as sent", () => {
    const sent = request("index.delete", { item_id: ITEM_ID });
    expect(knowledgeRequestSchema.parse(sent)).toEqual(sent);
  });

  it.each([
    ["no item id", {}],
    ["an item id that is not a UUID", { item_id: "item-1" }],
    ["an item id that is not a string", { item_id: 7 }],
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
    "index.delete": { item_id: ITEM_ID },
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
  const valid = request("index.delete", { item_id: ITEM_ID });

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
    ["in the request", request("index.delete", { item_id: ITEM_ID }, { priority: 1 })],
    ["in an upsert payload", request("index.upsert", upsertPayload({ draft: "text" }))],
    ["in a delete payload", request("index.delete", { item_id: ITEM_ID, version_id: VERSION_ID })],
    ["in a reconcile payload", request("index.reconcile", { keep: [], drop: [ITEM_ID] })],
  ])("%s", (_label, value) => {
    expect(accepts(value)).toBe(false);
  });
});

describe("the payload schemas on their own", () => {
  it("each one accepts its payload and refuses an unknown key", () => {
    expect(indexUpsertPayloadSchema.safeParse(upsertPayload()).success).toBe(true);
    expect(indexUpsertPayloadSchema.safeParse(upsertPayload({ extra: 1 })).success).toBe(false);

    expect(indexDeletePayloadSchema.safeParse({ item_id: ITEM_ID }).success).toBe(true);
    expect(indexDeletePayloadSchema.safeParse({ item_id: ITEM_ID, extra: 1 }).success).toBe(false);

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
    result: { item_id: ITEM_ID, version_id: VERSION_ID, chunks: 2, reembedded: true },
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
    ["index.upsert", { item_id: ITEM_ID, version_id: VERSION_ID, chunks: 1, reembedded: false }],
    ["index.delete", { item_id: ITEM_ID, deleted: true }],
    ["index.reconcile", { deleted: 3 }],
  ])("accepts a done result of %s", (kind, summary) => {
    expect(acceptsResult(result({ kind, status: "done", result: summary }))).toBe(true);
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
