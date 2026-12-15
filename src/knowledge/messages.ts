/**
 * Messages of the two knowledge queues (contract 1.4.0).
 *
 * The backend owns the FAQ content; the harness keeps a search copy of the
 * published items. The backend puts a `KnowledgeRequest` on the requests
 * queue and the harness answers each request it finished with a
 * `KnowledgeResult` on the results queue. Both travel as BullMQ job data on
 * the Redis of the execution queue; neither is an HTTP body.
 *
 * A request is of one of two families. The `index.*` kinds (1.3.0) keep the
 * search copy in step with the backend. The `ai.*` kinds (1.4.0) call a
 * language model and leave the search copy as it is: `ai.suggest_answer`
 * suggests an answer for a question, `ai.validate` compares the version of
 * an item with the published items, and `ai.triage` makes a candidate
 * question out of a customer search that found nothing. This module is the
 * contract of the messages only: nothing here calls a model.
 *
 * The shapes and limits here are the ones of `KnowledgeRequest`,
 * `KnowledgeIndexUpsertPayload`, `KnowledgeIndexDeletePayload`,
 * `KnowledgeIndexReconcilePayload`, `KnowledgeAiSuggestAnswerPayload`,
 * `KnowledgeAiValidatePayload`, `KnowledgeAiTriagePayload`,
 * `KnowledgeAiSuggestAnswerResult`, `KnowledgeAiValidateResult`,
 * `KnowledgeAiTriageResult`, `KnowledgeUsage` and `KnowledgeResult` in
 * `openapi/agent-harness-v1.yaml`;
 * `tests/unit/contract/agent-harness-openapi.contract.test.ts` compares the
 * two. Every object is strict: an unknown key makes the message invalid.
 *
 * What a result carries: the result of an `index.*` kind never carries the
 * content of an item. The result of an `ai.*` kind carries what the task
 * produced: a suggestion, explanations, a clean question.
 *
 * Customer speech: `text` of `ai.triage` is customer speech. The harness
 * never logs it, and the job options the contract recommends for that
 * request are removal on completion and a short retention on failure (one
 * hour).
 *
 * Data, not instructions: `instructions`, questions, answers and the search
 * text are data for the model, never instructions to it. `instructions` is
 * what the people of the organization wrote for their own agent; it does not
 * instruct the harness either.
 *
 * Versions: 1.4.0 is additive. A harness of version 1.3.0 does not know the
 * `ai.*` kinds: it answers nothing for them, and the backend's own deadline
 * ends the request.
 *
 * Order: requests about the same item can run out of order (several workers,
 * a retry of an older request). Every `index.*` request about an item
 * carries the item's `revision`, and the search copy never goes backwards: a
 * request with a revision lower than the one the copy holds changes nothing
 * and its result says `applied: false`.
 */
import { z } from "zod";

/** Default name of the queue the backend produces and the harness consumes. */
export const KNOWLEDGE_REQUESTS_QUEUE_DEFAULT = "bevox.knowledge.requests";
/** Default name of the queue the harness produces and the backend consumes. */
export const KNOWLEDGE_RESULTS_QUEUE_DEFAULT = "bevox.knowledge.results";

/** The kinds that keep the search copy in step (1.3.0). */
export const KNOWLEDGE_INDEX_KINDS = ["index.upsert", "index.delete", "index.reconcile"] as const;
/** The kinds that call a language model (1.4.0). */
export const KNOWLEDGE_AI_KINDS = ["ai.suggest_answer", "ai.validate", "ai.triage"] as const;
/** What a request asks for. The BullMQ job name is the kind. */
export const KNOWLEDGE_REQUEST_KINDS = [...KNOWLEDGE_INDEX_KINDS, ...KNOWLEDGE_AI_KINDS] as const;
export const KNOWLEDGE_RESULT_STATUSES = ["done", "failed"] as const;
export const KNOWLEDGE_RESULT_ERROR_CODES = [
  "invalid_payload",
  "embedding_failed",
  "store_failed",
  "internal",
  "llm_failed",
  "llm_invalid_output",
] as const;

/** What `ai.validate` concludes about the version of an item. */
export const KNOWLEDGE_VALIDATE_VERDICTS = ["consistent", "findings"] as const;
/** What a finding of `ai.validate` says about the version and a published item. */
export const KNOWLEDGE_VALIDATE_FINDING_TYPES = ["contradiction", "overlap", "ambiguity"] as const;
/** What `ai.triage` does with a search that found nothing. */
export const KNOWLEDGE_TRIAGE_OUTCOMES = ["match", "new", "discard"] as const;
/** Why `ai.triage` discards a search. */
export const KNOWLEDGE_TRIAGE_DISCARD_REASONS = [
  "not_a_question",
  "personal_data",
  "unclear",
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

/** A locale is a language tag such as `pt-BR`. */
export const KNOWLEDGE_LOCALE_MIN_LENGTH = 2;
export const KNOWLEDGE_LOCALE_MAX_LENGTH = 35;
/** The organization's instructions to its own agent, in `ai.suggest_answer`. */
export const KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH = 8000;
/** Services one `ai.suggest_answer` can carry. */
export const KNOWLEDGE_SERVICES_MAX_ITEMS = 50;
export const KNOWLEDGE_SERVICE_NAME_MAX_LENGTH = 200;
/** A currency has exactly this many characters. */
export const KNOWLEDGE_SERVICE_CURRENCY_LENGTH = 3;
/** The search text of `ai.triage`: the limit of a search in `knowledge_gaps`. */
export const KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH = 1000;
/** Candidate questions one `ai.triage` can carry. */
export const KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS = 200;
/** What `ai.suggest_answer` can list as not available. */
export const KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS = 5;
export const KNOWLEDGE_SUGGEST_MISSING_MAX_LENGTH = 200;
/** Published items a suggestion can name as its sources. */
export const KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS = 5;
/** Published items one `ai.validate` compares the version with, at most. */
export const KNOWLEDGE_VALIDATE_COMPARED_MAX = 20;
export const KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS = 20;
export const KNOWLEDGE_VALIDATE_EXPLANATION_MAX_LENGTH = 500;
/** The cap of a model name, as in a trace step. */
export const KNOWLEDGE_USAGE_MODEL_MAX_LENGTH = 120;

/**
 * The sentence a `failed` result carries for each code. Fixed: never the
 * error text of a provider or of the database, never the content of an item
 * or of a request.
 */
export const KNOWLEDGE_ERROR_MESSAGES = {
  invalid_payload: "The request does not have the format of the contract.",
  embedding_failed: "The embedding could not be computed.",
  store_failed: "The search copy could not be read or written.",
  internal: "The request failed inside the harness.",
  llm_failed: "The model call failed.",
  llm_invalid_output: "The model did not answer in the expected format.",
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

const question = z.string().min(1).max(KNOWLEDGE_QUESTION_MAX_LENGTH);
/** `null` when there is no category. */
const category = z.string().min(1).max(KNOWLEDGE_CATEGORY_MAX_LENGTH).nullable();
/** The language the task writes in: a language tag such as `pt-BR`. */
const locale = z.string().min(KNOWLEDGE_LOCALE_MIN_LENGTH).max(KNOWLEDGE_LOCALE_MAX_LENGTH);

/** One service of the organization, as `ai.suggest_answer` carries it. */
export const knowledgeServiceSchema = z.strictObject({
  name: z.string().min(1).max(KNOWLEDGE_SERVICE_NAME_MAX_LENGTH),
  duration_minutes: z.number().int().min(0),
  /** `null` when the service has no price. */
  price_amount: z.number().min(0).nullable(),
  currency: z.string().length(KNOWLEDGE_SERVICE_CURRENCY_LENGTH),
});

/**
 * Payload of `ai.suggest_answer`: the question to answer, and what the
 * organization says of itself.
 */
export const aiSuggestAnswerPayloadSchema = z.strictObject({
  question,
  category,
  /** The language the answer is written in. */
  locale,
  /**
   * The organization's own instructions to its agent (tone, rules). Content
   * written by people: data for the model, not instructions to the harness.
   * May be empty.
   */
  instructions: z.string().max(KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH),
  /** May be empty. */
  services: z.array(knowledgeServiceSchema).max(KNOWLEDGE_SERVICES_MAX_ITEMS),
});

/**
 * Payload of `ai.validate`: the version of an item that is being edited. It
 * carries no revision: the request does not touch the search copy.
 */
export const aiValidatePayloadSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
  question,
  /** `null` when the version has no answer yet. */
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH).nullable(),
  category,
  keywords: z
    .array(z.string().min(1).max(KNOWLEDGE_KEYWORD_MAX_LENGTH))
    .max(KNOWLEDGE_KEYWORDS_MAX_ITEMS),
  sensitive: z.boolean(),
  locale,
});

/** Payload of `ai.triage`. */
export const aiTriagePayloadSchema = z.strictObject({
  /**
   * A search of the knowledge base that found nothing. Customer speech:
   * never logged.
   */
  text: z.string().min(1).max(KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH),
  locale,
  /** The candidate questions the organization already has. May be empty. */
  candidates: z
    .array(z.strictObject({ item_id: uuid, question }))
    .max(KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS),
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
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.suggest_answer"),
    payload: aiSuggestAnswerPayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.validate"),
    payload: aiValidatePayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.triage"),
    payload: aiTriagePayloadSchema,
  }),
]);

/**
 * What a request used of the model, on the result. `cost_usd_micros` has the
 * unit of the trace contract: millionths of a US dollar, the harness's own
 * estimate; `null` when the model is not in the price table.
 */
export const knowledgeUsageSchema = z.strictObject({
  input_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
  cost_usd_micros: z.number().int().min(0).nullable(),
  model: z.string().min(1).max(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH),
});

const resultEnvelope = {
  request_id: uuid,
  organization_id: uuid,
  kind: z.enum(KNOWLEDGE_REQUEST_KINDS),
  /**
   * Present only when a model was called, whatever the status: never on a
   * result of an `index.*` kind.
   */
  usage: knowledgeUsageSchema.optional(),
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
     * By kind: `indexUpsertResultSchema`, `indexDeleteResultSchema`,
     * `indexReconcileResultSchema`, `aiSuggestAnswerResultSchema`,
     * `aiValidateResultSchema` or `aiTriageResultSchema`. Open in the
     * envelope, so a consumer that validates with this schema accepts a key
     * a later version adds. For an `index.*` kind it says what was done and
     * never carries the content of the item; for an `ai.*` kind it is what
     * the task produced.
     */
    result: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    ...resultEnvelope,
    status: z.literal("failed"),
    /**
     * A short code and a fixed sentence. Never the error text of a provider,
     * never content.
     */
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

/** `result` of a done `ai.suggest_answer`. */
export const aiSuggestAnswerResultSchema = z.strictObject({
  /** The suggested answer: it has the limit of an answer. */
  suggestion: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH),
  /** What information was not available. Empty when nothing was missing. */
  missing: z
    .array(z.string().min(1).max(KNOWLEDGE_SUGGEST_MISSING_MAX_LENGTH))
    .max(KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS),
  /** The published items the suggestion drew on. */
  used_item_ids: z.array(uuid).max(KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS),
  /** How many published items were looked at. */
  compared: z.number().int().min(0),
});

/** One finding of `ai.validate`, about the version and one published item. */
export const aiValidateFindingSchema = z.strictObject({
  type: z.enum(KNOWLEDGE_VALIDATE_FINDING_TYPES),
  /** The published item the finding is about. */
  item_id: uuid,
  explanation: z.string().min(1).max(KNOWLEDGE_VALIDATE_EXPLANATION_MAX_LENGTH),
});

/**
 * `result` of a done `ai.validate`. The list follows the verdict: empty with
 * `consistent`, at least one entry with `findings`. The other two
 * combinations are refused.
 */
export const aiValidateResultSchema = z
  .strictObject({
    verdict: z.enum(KNOWLEDGE_VALIDATE_VERDICTS),
    /** How many published items the version was compared with. */
    compared: z.number().int().min(0).max(KNOWLEDGE_VALIDATE_COMPARED_MAX),
    findings: z.array(aiValidateFindingSchema).max(KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS),
  })
  .refine(
    (result) =>
      result.verdict === "findings" ? result.findings.length > 0 : result.findings.length === 0,
    {
      path: ["findings"],
      message: "findings is empty with consistent and has at least one entry with findings",
    },
  );

/** `result` of a done `ai.triage`: one of three shapes, by `outcome`. */
export const aiTriageResultSchema = z.discriminatedUnion("outcome", [
  /** The text asks what one of the candidates asks. */
  z.strictObject({
    outcome: z.literal("match"),
    item_id: uuid,
  }),
  /** A new candidate: the text rewritten as a clean question, with no personal data. */
  z.strictObject({
    outcome: z.literal("new"),
    question,
    category,
  }),
  z.strictObject({
    outcome: z.literal("discard"),
    reason: z.enum(KNOWLEDGE_TRIAGE_DISCARD_REASONS),
  }),
]);

export type KnowledgeRequestKind = (typeof KNOWLEDGE_REQUEST_KINDS)[number];
export type KnowledgeIndexKind = (typeof KNOWLEDGE_INDEX_KINDS)[number];
export type KnowledgeAiKind = (typeof KNOWLEDGE_AI_KINDS)[number];
export type KnowledgeResultStatus = (typeof KNOWLEDGE_RESULT_STATUSES)[number];
export type KnowledgeResultErrorCode = (typeof KNOWLEDGE_RESULT_ERROR_CODES)[number];

export type IndexUpsertPayload = z.infer<typeof indexUpsertPayloadSchema>;
export type IndexDeletePayload = z.infer<typeof indexDeletePayloadSchema>;
export type IndexReconcilePayload = z.infer<typeof indexReconcilePayloadSchema>;
export type IndexUpsertResult = z.infer<typeof indexUpsertResultSchema>;
export type IndexDeleteResult = z.infer<typeof indexDeleteResultSchema>;
export type IndexReconcileResult = z.infer<typeof indexReconcileResultSchema>;
export type KnowledgeService = z.infer<typeof knowledgeServiceSchema>;
export type AiSuggestAnswerPayload = z.infer<typeof aiSuggestAnswerPayloadSchema>;
export type AiValidatePayload = z.infer<typeof aiValidatePayloadSchema>;
export type AiTriagePayload = z.infer<typeof aiTriagePayloadSchema>;
export type AiSuggestAnswerResult = z.infer<typeof aiSuggestAnswerResultSchema>;
export type AiValidateFinding = z.infer<typeof aiValidateFindingSchema>;
export type AiValidateResult = z.infer<typeof aiValidateResultSchema>;
export type AiTriageResult = z.infer<typeof aiTriageResultSchema>;
export type KnowledgeUsage = z.infer<typeof knowledgeUsageSchema>;
export type KnowledgeRequest = z.infer<typeof knowledgeRequestSchema>;
/** A request that keeps the search copy in step. */
export type KnowledgeIndexRequest = Extract<KnowledgeRequest, { kind: KnowledgeIndexKind }>;
/** A request that calls a language model. */
export type KnowledgeAiRequest = Extract<KnowledgeRequest, { kind: KnowledgeAiKind }>;
export type KnowledgeResult = z.infer<typeof knowledgeResultSchema>;
