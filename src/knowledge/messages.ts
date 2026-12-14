/**
 * Messages of the two knowledge queues (contract 1.3.0).
 *
 * The backend owns the FAQ content; the harness keeps a search copy of the
 * published items. The backend puts a `KnowledgeRequest` on the requests
 * queue and the harness answers each request it finished with a
 * `KnowledgeResult` on the results queue. Both travel as BullMQ job data on
 * the Redis of the execution queue; neither is an HTTP body.
 *
 * The shapes and limits here are the ones of `KnowledgeRequest`,
 * `KnowledgeIndexUpsertPayload`, `KnowledgeIndexDeletePayload`,
 * `KnowledgeIndexReconcilePayload` and `KnowledgeResult` in
 * `openapi/agent-harness-v1.yaml`;
 * `tests/unit/contract/agent-harness-openapi.contract.test.ts` compares the
 * two. Every object is strict: an unknown key makes the message invalid.
 *
 * Order: requests about the same item can run out of order (several workers,
 * a retry of an older request). Every request about an item carries the
 * item's `revision`, and the search copy never goes backwards: a request with
 * a revision lower than the one the copy holds changes nothing and its result
 * says `applied: false`.
 */
import { z } from "zod";

/** Default name of the queue the backend produces and the harness consumes. */
export const KNOWLEDGE_REQUESTS_QUEUE_DEFAULT = "bevox.knowledge.requests";
/** Default name of the queue the harness produces and the backend consumes. */
export const KNOWLEDGE_RESULTS_QUEUE_DEFAULT = "bevox.knowledge.results";

/** What a request asks for. The BullMQ job name is the kind. */
export const KNOWLEDGE_REQUEST_KINDS = ["index.upsert", "index.delete", "index.reconcile"] as const;
export const KNOWLEDGE_RESULT_STATUSES = ["done", "failed"] as const;
export const KNOWLEDGE_RESULT_ERROR_CODES = [
  "invalid_payload",
  "embedding_failed",
  "store_failed",
  "internal",
] as const;

export const KNOWLEDGE_QUESTION_MAX_LENGTH = 500;
export const KNOWLEDGE_ANSWER_MAX_LENGTH = 4000;
export const KNOWLEDGE_KEYWORDS_MAX_ITEMS = 20;
export const KNOWLEDGE_KEYWORD_MAX_LENGTH = 60;
export const KNOWLEDGE_CATEGORY_MAX_LENGTH = 80;
/** Items one `index.reconcile` can name in `keep`. */
export const KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS = 2000;
export const KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH = 200;
/** Lowest revision an item can have. */
export const KNOWLEDGE_REVISION_MIN = 1;

/**
 * The sentence a `failed` result carries for each code. Fixed: never the
 * error text of a provider or of the database, never the content of an item.
 */
export const KNOWLEDGE_ERROR_MESSAGES = {
  invalid_payload: "The request does not have the format of the contract.",
  embedding_failed: "The embedding could not be computed.",
  store_failed: "The search copy could not be written.",
  internal: "The request failed inside the harness.",
} as const satisfies Record<(typeof KNOWLEDGE_RESULT_ERROR_CODES)[number], string>;

const uuid = z.string().uuid();

/**
 * Revision of the item in the backend when the request was created: an
 * integer the backend raises on every write to the item.
 */
const revision = z.number().int().min(KNOWLEDGE_REVISION_MIN);

/** Payload of `index.upsert`: the published content of one item, and nothing else. */
export const indexUpsertPayloadSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
  revision,
  question: z.string().min(1).max(KNOWLEDGE_QUESTION_MAX_LENGTH),
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH),
  keywords: z
    .array(z.string().min(1).max(KNOWLEDGE_KEYWORD_MAX_LENGTH))
    .max(KNOWLEDGE_KEYWORDS_MAX_ITEMS),
  /** `null` when the item has no category. */
  category: z.string().min(1).max(KNOWLEDGE_CATEGORY_MAX_LENGTH).nullable(),
  sensitive: z.boolean(),
});

/** Payload of `index.delete`. */
export const indexDeletePayloadSchema = z.strictObject({
  item_id: uuid,
  revision,
});

/** Payload of `index.reconcile`. */
export const indexReconcilePayloadSchema = z.strictObject({
  /**
   * The items that must stay: every other `faq` document of the organization
   * is deleted, and the revisions held for the ones that stay are forgotten,
   * so the upserts that follow a reconcile always apply. May be empty.
   */
  keep: z.array(uuid).max(KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS),
});

const requestEnvelope = {
  request_id: uuid,
  organization_id: uuid,
};

/**
 * What the backend puts on the requests queue. The payload is the one of the
 * kind: an `index.upsert` that carries a delete payload is invalid.
 */
export const knowledgeRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("index.upsert"),
    payload: indexUpsertPayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("index.delete"),
    payload: indexDeletePayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("index.reconcile"),
    payload: indexReconcilePayloadSchema,
  }),
]);

const resultEnvelope = {
  request_id: uuid,
  organization_id: uuid,
  kind: z.enum(KNOWLEDGE_REQUEST_KINDS),
};

/**
 * What the harness puts on the results queue, one per request it finished.
 * `done` carries `result` and never `error`; `failed` carries `error` and
 * never `result`.
 */
export const knowledgeResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...resultEnvelope,
    status: z.literal("done"),
    /**
     * What was done, by kind: `indexUpsertResultSchema`,
     * `indexDeleteResultSchema` or `indexReconcileResultSchema`. Open in the
     * envelope, so a consumer that validates with this schema accepts a key
     * a later version adds. Never the content of the item.
     */
    result: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    ...resultEnvelope,
    status: z.literal("failed"),
    /** A short code and a fixed sentence. Never the content of the item. */
    error: z.strictObject({
      code: z.enum(KNOWLEDGE_RESULT_ERROR_CODES),
      message: z.string().min(1).max(KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH),
    }),
  }),
]);

/**
 * `result` of a done `index.upsert`. `applied: false`: the copy already
 * holds a newer revision of the item, so nothing changed.
 */
export const indexUpsertResultSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
  /** Chunks the document of the item has after the request. */
  chunks: z.number().int().min(0),
  /** The vectors of the item were computed again. */
  reembedded: z.boolean(),
  applied: z.boolean(),
});

/** `result` of a done `index.delete`. */
export const indexDeleteResultSchema = z.strictObject({
  item_id: uuid,
  /** There was indexed content and it is gone now. */
  deleted: z.boolean(),
  applied: z.boolean(),
});

/** `result` of a done `index.reconcile`. */
export const indexReconcileResultSchema = z.strictObject({
  /** How many documents were removed. */
  deleted: z.number().int().min(0),
});

export type KnowledgeRequestKind = (typeof KNOWLEDGE_REQUEST_KINDS)[number];
export type KnowledgeResultStatus = (typeof KNOWLEDGE_RESULT_STATUSES)[number];
export type KnowledgeResultErrorCode = (typeof KNOWLEDGE_RESULT_ERROR_CODES)[number];

export type IndexUpsertPayload = z.infer<typeof indexUpsertPayloadSchema>;
export type IndexDeletePayload = z.infer<typeof indexDeletePayloadSchema>;
export type IndexReconcilePayload = z.infer<typeof indexReconcilePayloadSchema>;
export type IndexUpsertResult = z.infer<typeof indexUpsertResultSchema>;
export type IndexDeleteResult = z.infer<typeof indexDeleteResultSchema>;
export type IndexReconcileResult = z.infer<typeof indexReconcileResultSchema>;
export type KnowledgeRequest = z.infer<typeof knowledgeRequestSchema>;
export type KnowledgeResult = z.infer<typeof knowledgeResultSchema>;
