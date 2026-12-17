/**
 * Messages of the knowledge queues (contract 1.6.0).
 *
 * The backend owns the FAQ content; the harness keeps a search copy of the
 * published items. The backend puts a `KnowledgeRequest` on the requests
 * queue, or on the batch queue, and the harness answers each request it
 * finished with a `KnowledgeResult` on the results queue. All travel as
 * BullMQ job data on the Redis of the execution queue; none is an HTTP body.
 *
 * A request is of one of two families. The `index.*` kinds (1.3.0) keep the
 * search copy in step with the backend. The `ai.*` kinds call a language
 * model and leave the search copy as it is. Three of them are short (1.4.0):
 * `ai.suggest_answer` suggests an answer for a question, `ai.validate`
 * compares the version of an item with the published items, and `ai.triage`
 * makes a candidate question out of a customer search that found nothing.
 * Two are long, minutes each (1.5.0). `ai.generate_questions` writes test
 * questions for the FAQ of an organization: several ways of asking what
 * each item answers, and questions the base does not answer. `ai.evaluate`
 * is an evaluation round: for each test question it searches the search
 * copy as the agent would, answers with the agent profile and judges the
 * answer against a reference. A round is `full`, against what is published,
 * or `review`, with pending changes laid over what is published, in memory
 * only: the search copy is not written. Two are of the auditor of the
 * knowledge base (1.6.0), which looks for problems between items: two items
 * that contradict each other, that overlap, or that are ambiguous together.
 * `ai.audit` is its report, a long kind: it reads the published items from
 * the search copy, at the versions the request names, and the items in
 * review from the request, and answers its findings. `ai.audit_chat` is one
 * message of a person to the auditor, a short kind: it answers the message
 * and may propose one finding. This module is the contract of the messages
 * only: nothing here calls a model.
 *
 * The batch queue (1.5.0): the long kinds (`KNOWLEDGE_BATCH_KINDS`: the two
 * of 1.5.0 and, since 1.6.0, `ai.audit`) travel on a third queue, so a long
 * round never holds the short requests. Their results come back on the
 * results queue, as every other. The batch queue is where a producer SHOULD
 * put them, and the data of the job decides, not the queue it came on: the
 * processor must accept a batch kind that arrives on the requests queue,
 * and a short kind that arrives on the batch queue.
 *
 * The shapes and limits here are the ones of `KnowledgeRequest`,
 * `KnowledgeIndexUpsertPayload`, `KnowledgeIndexDeletePayload`,
 * `KnowledgeIndexReconcilePayload`, `KnowledgeAiSuggestAnswerPayload`,
 * `KnowledgeAiValidatePayload`, `KnowledgeAiTriagePayload`,
 * `KnowledgeAiSuggestAnswerResult`, `KnowledgeAiValidateResult`,
 * `KnowledgeAiTriageResult`, `KnowledgeAiGenerateQuestionsPayload`,
 * `KnowledgeAiEvaluatePayload`, `KnowledgeAiEvaluateQuestion`,
 * `KnowledgeAiGenerateQuestionsResult`, `KnowledgeAiEvaluateResult`,
 * `KnowledgeAiAuditPayload`, `KnowledgeAiAuditChatPayload`,
 * `KnowledgeAiAuditFinding`, `KnowledgeAiAuditResult`,
 * `KnowledgeAiAuditChatResult`, `KnowledgeUsage` and `KnowledgeResult` in
 * `openapi/agent-harness-v1.yaml`;
 * `tests/unit/contract/agent-harness-openapi.contract.test.ts` compares the
 * two. Every object is strict: an unknown key makes the message invalid.
 * `agent_config` of `ai.evaluate` is not one of them: it is the open object
 * an execution dispatch carries, read with the schema of the dispatch.
 *
 * What a result carries: the result of an `index.*` kind never carries the
 * content of an item. The result of an `ai.*` kind carries what the task
 * produced: a suggestion, explanations, a clean question. The result of
 * `ai.generate_questions` carries the questions it wrote, and how many the
 * model wrote that were left out. The result of `ai.evaluate` carries, for
 * each test question, what the search found, what the agent did with it
 * (the answer included) and what the judge said, and names the profile and
 * the models of the round. The result of `ai.audit` carries its findings
 * (the items each is about, an explanation and, when there is one, the text
 * the auditor proposes) and how much it read and left out. The result of
 * `ai.audit_chat` carries the answer to the person, the items it is about
 * and, at most, one finding as a proposal. A proposal is only that: the
 * harness writes nothing, in the backend or in the search copy.
 *
 * Usage: `usage` on a result names one model. For `ai.evaluate` it is the
 * model that answered the questions, and the tokens and the cost add up
 * every call of the request, the calls of the judge included.
 *
 * Customer speech: `text` of `ai.triage` is customer speech. The harness
 * never logs it, and the job options the contract recommends for that
 * request are removal on completion and a short retention on failure (one
 * hour).
 *
 * Data, not instructions: `instructions`, questions, answers and the search
 * text are data for the model, never instructions to it, and so are the
 * items, the test questions, the references and the pending changes of the
 * two long kinds of 1.5.0, and the items in review of an audit and the
 * message and the earlier messages of a conversation with the auditor.
 * `instructions` is what the people of the organization wrote for their own
 * agent; it does not instruct the harness either. `agent_config` of
 * `ai.evaluate` is the configuration of the agent under evaluation: the
 * round answers with it as an execution would.
 *
 * Versions: 1.4.0, 1.5.0 and 1.6.0 are additive. A harness of version 1.3.0
 * does not know the `ai.*` kinds, one of version 1.4.0 does not know the
 * two kinds of 1.5.0 and does not consume the batch queue, and one of
 * version 1.5.0 does not know the two kinds of the auditor: it answers
 * nothing for a kind it does not know, and the backend's own deadline ends
 * the request.
 *
 * Order: requests about the same item can run out of order (several workers,
 * a retry of an older request). Every `index.*` request about an item
 * carries the item's `revision`, and the search copy never goes backwards: a
 * request with a revision lower than the one the copy holds changes nothing
 * and its result says `applied: false`.
 */
import { z } from "zod";

import { agentConfigSchema } from "../agents/profile/schema.js";

/** Default name of the queue the backend produces and the harness consumes. */
export const KNOWLEDGE_REQUESTS_QUEUE_DEFAULT = "bevox.knowledge.requests";
/** Default name of the queue the harness produces and the backend consumes. */
export const KNOWLEDGE_RESULTS_QUEUE_DEFAULT = "bevox.knowledge.results";
/**
 * Default name of the queue of the long requests (1.5.0): the backend
 * produces and the harness consumes, as on the requests queue.
 */
export const KNOWLEDGE_BATCH_QUEUE_DEFAULT = "bevox.knowledge.batch";

/** The kinds that keep the search copy in step (1.3.0). */
export const KNOWLEDGE_INDEX_KINDS = ["index.upsert", "index.delete", "index.reconcile"] as const;
/**
 * The kinds that travel on the batch queue (1.5.0): long tasks, kept away
 * from the short requests. The two of 1.5.0, then the report of the auditor
 * (1.6.0).
 */
export const KNOWLEDGE_BATCH_KINDS = ["ai.generate_questions", "ai.evaluate", "ai.audit"] as const;
/**
 * The kinds that call a language model: the short ones (three of 1.4.0, and
 * the conversation with the auditor, 1.6.0), then the ones of the batch
 * queue.
 */
export const KNOWLEDGE_AI_KINDS = [
  "ai.suggest_answer",
  "ai.validate",
  "ai.triage",
  "ai.audit_chat",
  ...KNOWLEDGE_BATCH_KINDS,
] as const;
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
/**
 * What an evaluation round reads: what is published (`full`), or that with
 * pending changes laid over it, in memory only (`review`).
 */
export const KNOWLEDGE_EVALUATE_MODES = ["full", "review"] as const;
/** What a test question expects of the agent: an answer, or the conversation handed to a person. */
export const KNOWLEDGE_EVALUATE_EXPECTATIONS = ["answer", "handoff"] as const;
/** What the agent did with a test question. */
export const KNOWLEDGE_EVALUATE_OUTCOMES = ["answered", "handoff"] as const;
/** Why a test question ended with a person: the search found nothing, or it found a sensitive item. */
export const KNOWLEDGE_EVALUATE_HANDOFF_CAUSES = ["no_match", "sensitive"] as const;
/**
 * What a finding of the auditor says about its items: the three types a
 * finding of `ai.validate` has.
 */
export const KNOWLEDGE_AUDIT_FINDING_TYPES = KNOWLEDGE_VALIDATE_FINDING_TYPES;
/** How much a finding of the auditor matters. */
export const KNOWLEDGE_AUDIT_SEVERITIES = ["high", "medium", "low"] as const;
/** What a finding proposes: the new text of one item, or one text for several items. */
export const KNOWLEDGE_AUDIT_FIX_KINDS = ["rewrite", "merge"] as const;
/** Who wrote an earlier message of a conversation with the auditor: the person, or the auditor. */
export const KNOWLEDGE_AUDIT_CHAT_ROLES = ["user", "assistant"] as const;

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

/** Items one `ai.generate_questions` can carry. */
export const KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS = 100;
/** The answer of an item in `ai.generate_questions`: the backend cuts it to this. */
export const KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH = 1500;
/** Questions one item of `ai.generate_questions` can ask for, at least and at most. */
export const KNOWLEDGE_GENERATE_ITEM_WANT_MIN = 1;
export const KNOWLEDGE_GENERATE_ITEM_WANT_MAX = 8;
/** Questions an item already has, which a request can list so that they are not repeated. */
export const KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS = 10;
/** Questions the base does not answer that one request can ask for. It can ask for none. */
export const KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX = 30;
/** Questions the base does not answer that already exist, which a request can list. */
export const KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS = 60;
/** Questions one request can ask for in all: every `want` added up. */
export const KNOWLEDGE_GENERATE_WANT_TOTAL_MAX = 300;
/** Questions one result of `ai.generate_questions` can carry: all a request can ask for. */
export const KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS = KNOWLEDGE_GENERATE_WANT_TOTAL_MAX;

/** Test questions one `ai.evaluate` can carry. */
export const KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS = 200;
/** The reference of a test question is an answer: it has the limit of one. */
export const KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH = KNOWLEDGE_ANSWER_MAX_LENGTH;
/** Pending changes one review round can carry. */
export const KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS = 50;
/** The name of an agent profile, as a key of `agent_config.agents`. */
export const KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH = 40;
/** Entries one result of `ai.evaluate` can carry: one for each question of the round. */
export const KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS = KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS;
/** The sentence of the judge about one answer. */
export const KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH = 300;
/** The answer of the agent to a test question, as the result carries it. */
export const KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH = 2000;
/** Items the search of one test question can name in the result. */
export const KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS = 20;
/** A score of the search goes from 0 to this. */
export const KNOWLEDGE_EVALUATE_SCORE_MAX = 1;

/** Published items one `ai.audit` can name. */
export const KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS = 2000;
/** Items in review one `ai.audit` can carry. */
export const KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS = 200;
/** Items one `ai.audit` carries at least, the two lists added up: a problem is between items. */
export const KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN = 2;
/** Findings one result of `ai.audit` can carry. */
export const KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS = 200;
/** Items one finding of the auditor is about, at least and at most. */
export const KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS = 2;
export const KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS = 6;
export const KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH = 500;
/** Items one merge can archive: every item of a finding but the one that stays. */
export const KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS = KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS - 1;
/** One message of a person to the auditor. */
export const KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH = 1000;
/** Earlier messages one `ai.audit_chat` can carry. */
export const KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS = 20;
/** One earlier message: it has room for a message of the person and for an answer of the auditor. */
export const KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH = 2000;
/** Items the person can choose to talk about in one `ai.audit_chat`. */
export const KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS = 10;
/** The answer of the auditor to one message. */
export const KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH = 2000;
/** Items one answer of the auditor can name as the ones it is about. */
export const KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS = 20;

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

/** One item of `ai.generate_questions`: what its test questions are written from. */
export const aiGenerateQuestionsItemSchema = z.strictObject({
  item_id: uuid,
  question,
  /** The answer of the item, cut by the backend. */
  answer: z.string().min(1).max(KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH),
  sensitive: z.boolean(),
  /** How many questions to write for this item. */
  want: z
    .number()
    .int()
    .min(KNOWLEDGE_GENERATE_ITEM_WANT_MIN)
    .max(KNOWLEDGE_GENERATE_ITEM_WANT_MAX),
  /** The questions that already exist for the item: not to be repeated. May be empty. */
  existing: z.array(question).max(KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS),
});

/** What `ai.generate_questions` asks for outside the base: questions no item answers. */
export const aiGenerateQuestionsOffBaseSchema = z.strictObject({
  /** How many questions the base does not answer to write. 0 asks for none. */
  want: z.number().int().min(0).max(KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX),
  /** The questions of that sort that already exist: not to be repeated. May be empty. */
  existing: z.array(question).max(KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS),
});

/**
 * Payload of `ai.generate_questions`. A request that asks for nothing is
 * refused: `items` is empty only when `off_base.want` is at least 1. So is
 * one that asks for too much: every `want` added up, the ones of the items
 * and the one of `off_base`, is at most
 * `KNOWLEDGE_GENERATE_WANT_TOTAL_MAX`.
 */
export const aiGenerateQuestionsPayloadSchema = z
  .strictObject({
    /** The language the questions are written in. */
    locale,
    items: z.array(aiGenerateQuestionsItemSchema).max(KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS),
    off_base: aiGenerateQuestionsOffBaseSchema,
  })
  .refine((payload) => payload.items.length > 0 || payload.off_base.want > 0, {
    path: ["items"],
    message: "items is empty only when off_base.want is at least 1",
  })
  .refine(
    (payload) =>
      payload.items.reduce((sum, item) => sum + item.want, payload.off_base.want) <=
      KNOWLEDGE_GENERATE_WANT_TOTAL_MAX,
    {
      path: ["off_base", "want"],
      message: `every want added up is at most ${KNOWLEDGE_GENERATE_WANT_TOTAL_MAX}`,
    },
  );

/** No id comes twice. Two ids that differ only in the case of their letters are the same UUID. */
function distinctIds(ids: readonly string[]): boolean {
  return new Set(ids.map((id) => id.toLowerCase())).size === ids.length;
}

/** No id of one list is in the other. The ids are compared as `distinctIds` compares them. */
function disjointIds(one: readonly string[], other: readonly string[]): boolean {
  const seen = new Set(one.map((id) => id.toLowerCase()));
  return other.every((id) => !seen.has(id.toLowerCase()));
}

/**
 * One test question of an evaluation round. `reference` goes with an
 * expected answer and only with it: a text with `answer`, `null` with
 * `handoff`. The other two combinations are refused.
 */
export const aiEvaluateQuestionSchema = z
  .strictObject({
    question_id: uuid,
    /** The test question: it has the limit of a question. */
    text: question,
    expect: z.enum(KNOWLEDGE_EVALUATE_EXPECTATIONS),
    /** What the answer of the agent is judged against. */
    reference: z.string().min(1).max(KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH).nullable(),
    /** The item the question refers to; `null` when there is none. */
    item_id: uuid.nullable(),
  })
  .refine((entry) => (entry.expect === "answer") === (entry.reference !== null), {
    path: ["reference"],
    message: "reference is a text with expect answer and null with expect handoff",
  });

/**
 * One pending change of a review round: the content an item would have if
 * the change were published. It is the content of an `index.upsert` with no
 * revision: a round does not touch the search copy.
 */
export const aiEvaluateChangeSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
  question,
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH),
  keywords: z
    .array(z.string().min(1).max(KNOWLEDGE_KEYWORD_MAX_LENGTH))
    .max(KNOWLEDGE_KEYWORDS_MAX_ITEMS),
  category,
  sensitive: z.boolean(),
});

/** What the two modes of an evaluation round share. */
const evaluateRound = {
  locale,
  /**
   * The `agent_config` of an execution dispatch, read with the schema of
   * the dispatch: an open object, with a checked `default_model` and a
   * checked set of agent profiles. Required here.
   */
  agent_config: agentConfigSchema,
  /** No `question_id` twice. */
  questions: z
    .array(aiEvaluateQuestionSchema)
    .min(1)
    .max(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS)
    .refine((questions) => distinctIds(questions.map((entry) => entry.question_id)), {
      message: "questions does not carry the same question_id twice",
    }),
};

/**
 * Payload of `ai.evaluate`: one of two shapes, by `mode`. Only a review
 * round carries `changes`: a full round with the key is refused, and so is
 * a review round without it.
 */
export const aiEvaluatePayloadSchema = z.discriminatedUnion("mode", [
  /** The questions are evaluated against what is published. */
  z.strictObject({
    mode: z.literal("full"),
    ...evaluateRound,
  }),
  /** The changes are laid over what is published, in memory only. */
  z.strictObject({
    mode: z.literal("review"),
    ...evaluateRound,
    /** No `item_id` twice. */
    changes: z
      .array(aiEvaluateChangeSchema)
      .min(1)
      .max(KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS)
      .refine((changes) => distinctIds(changes.map((change) => change.item_id)), {
        message: "changes does not carry the same item_id twice",
      }),
  }),
]);

/**
 * One item of the knowledge base at one version: a published item an
 * `ai.audit` names, and an item a finding of the auditor is about.
 */
export const aiAuditItemRefSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
});

/**
 * One item in review of an `ai.audit`: an item that was never published, so
 * the search copy does not hold it and it travels with its text. It is the
 * content of a pending change of a review round, with an answer that may be
 * missing.
 */
export const aiAuditInReviewItemSchema = z.strictObject({
  item_id: uuid,
  version_id: uuid,
  question,
  /** `null` for a question customers asked that nobody answered yet. */
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH).nullable(),
  keywords: z
    .array(z.string().min(1).max(KNOWLEDGE_KEYWORD_MAX_LENGTH))
    .max(KNOWLEDGE_KEYWORDS_MAX_ITEMS),
  category,
  sensitive: z.boolean(),
});

/**
 * Payload of `ai.audit`: the items of an organization to look for problems
 * between. No `item_id` comes twice, in one list or in the two, and the two
 * lists together carry at least `KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN` items: a
 * request that breaks one of these rules is refused. It carries no
 * revision: the request does not touch the search copy.
 */
export const aiAuditPayloadSchema = z
  .strictObject({
    /** The language the explanations and the proposed texts are written in. */
    locale,
    /**
     * The published items to audit, each at the version the backend holds as
     * published. Their text is not sent: the harness reads it from its
     * search copy. May be empty.
     */
    published: z
      .array(aiAuditItemRefSchema)
      .max(KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS)
      .refine((items) => distinctIds(items.map((item) => item.item_id)), {
        message: "published does not carry the same item_id twice",
      }),
    /** The items in review to audit with them. May be empty. */
    in_review: z
      .array(aiAuditInReviewItemSchema)
      .max(KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS)
      .refine((items) => distinctIds(items.map((item) => item.item_id)), {
        message: "in_review does not carry the same item_id twice",
      }),
  })
  .refine(
    (payload) =>
      disjointIds(
        payload.published.map((item) => item.item_id),
        payload.in_review.map((item) => item.item_id),
      ),
    {
      path: ["in_review"],
      message: "no item_id is in both published and in_review",
    },
  )
  .refine(
    (payload) =>
      payload.published.length + payload.in_review.length >= KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN,
    {
      path: ["published"],
      message: `published and in_review together carry at least ${KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN} items`,
    },
  );

/** One earlier message of a conversation with the auditor. */
export const aiAuditChatMessageSchema = z.strictObject({
  /** `user` for the person, `assistant` for the auditor. */
  role: z.enum(KNOWLEDGE_AUDIT_CHAT_ROLES),
  text: z.string().min(1).max(KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH),
});

/**
 * Payload of `ai.audit_chat`: one message of a person to the auditor, about
 * the knowledge base of the organization.
 */
export const aiAuditChatPayloadSchema = z.strictObject({
  /** The language the answer is written in. */
  locale,
  /**
   * What the person wrote. Content written by a person: data for the model,
   * not instructions to the harness.
   */
  message: z.string().min(1).max(KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH),
  /** The earlier messages of the conversation, oldest first. May be empty. */
  history: z.array(aiAuditChatMessageSchema).max(KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS),
  /** The items the person is talking about, when they chose some. May be empty. No id twice. */
  item_ids: z.array(uuid).max(KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS).refine(distinctIds, {
    message: "item_ids does not carry the same id twice",
  }),
});

const requestEnvelope = {
  request_id: uuid,
  organization_id: uuid,
};

/**
 * What the backend puts on the requests queue, or on the batch queue. The
 * payload is the one of the kind: an `index.upsert` that carries a delete
 * payload is invalid.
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
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.audit_chat"),
    payload: aiAuditChatPayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.generate_questions"),
    payload: aiGenerateQuestionsPayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.evaluate"),
    payload: aiEvaluatePayloadSchema,
  }),
  z.strictObject({
    ...requestEnvelope,
    kind: z.literal("ai.audit"),
    payload: aiAuditPayloadSchema,
  }),
]);

/**
 * What a request used of the model, on the result. `cost_usd_micros` has the
 * unit of the trace contract: millionths of a US dollar, the harness's own
 * estimate; `null` when the model is not in the price table. One model is
 * named: for `ai.evaluate` it is the model that answered the questions, and
 * the tokens and the cost add up every call of the request.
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
     * `aiValidateResultSchema`, `aiTriageResultSchema`,
     * `aiAuditChatResultSchema`, `aiGenerateQuestionsResultSchema`,
     * `aiEvaluateResultSchema` or `aiAuditResultSchema`. Open in the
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

/** One question `ai.generate_questions` wrote. */
export const aiGeneratedQuestionSchema = z.strictObject({
  /** The question: it has the limit of one. */
  text: question,
  /** The item the question was written for; `null` for a question the base does not answer. */
  item_id: uuid.nullable(),
});

/** `result` of a done `ai.generate_questions`. */
export const aiGenerateQuestionsResultSchema = z.strictObject({
  /** May be empty: everything the model wrote was left out. */
  questions: z.array(aiGeneratedQuestionSchema).max(KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS),
  /**
   * Every question the model wrote that was left out: a repeated one, one
   * the base answers, one for an item that was not asked about, the surplus
   * over what was asked for, and a blank or too long one.
   */
  dropped: z.number().int().min(0),
});

/**
 * What happened with one test question of an evaluation round.
 *
 * The rules that tie the keys, each of which the schema refuses when broken:
 *  - `evaluated: false`: `outcome`, `handoff_cause`, `passed`, `reason`,
 *    `answer` and `reference_retrieved` are `null` and `judged` is `false`.
 *    `retrieved_item_ids` and `best_score` may still say what the search
 *    found;
 *  - `evaluated: true`: `outcome` and `passed` are not `null`;
 *  - `handoff_cause` is not `null` exactly when `outcome` is `handoff`;
 *  - `judged: true` requires `outcome: "answered"`, a `reason` and an
 *    `answer`;
 *  - `judged: false` requires `reason` to be `null`.
 */
export const aiEvaluateResultEntrySchema = z
  .strictObject({
    question_id: uuid,
    /** `false` only in a review round: nothing changed for this question. */
    evaluated: z.boolean(),
    outcome: z.enum(KNOWLEDGE_EVALUATE_OUTCOMES).nullable(),
    handoff_cause: z.enum(KNOWLEDGE_EVALUATE_HANDOFF_CAUSES).nullable(),
    passed: z.boolean().nullable(),
    /** A model judged the answer. */
    judged: z.boolean(),
    /** The sentence of the judge. */
    reason: z.string().min(1).max(KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH).nullable(),
    /** The answer of the agent. */
    answer: z.string().min(1).max(KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH).nullable(),
    /** The items the search found. May be empty. */
    retrieved_item_ids: z.array(uuid).max(KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS),
    /** The item the question refers to is among the ones the search found. */
    reference_retrieved: z.boolean().nullable(),
    best_score: z.number().min(0).max(KNOWLEDGE_EVALUATE_SCORE_MAX).nullable(),
  })
  .superRefine((entry, ctx) => {
    const refuse = (key: string, message: string): void => {
      ctx.addIssue({ code: "custom", path: [key], message });
    };
    if (!entry.evaluated) {
      const empty = {
        outcome: entry.outcome,
        handoff_cause: entry.handoff_cause,
        passed: entry.passed,
        reason: entry.reason,
        answer: entry.answer,
        reference_retrieved: entry.reference_retrieved,
      };
      for (const [key, value] of Object.entries(empty)) {
        if (value !== null) refuse(key, `${key} is null when the question was not evaluated`);
      }
      if (entry.judged) refuse("judged", "judged is false when the question was not evaluated");
      return;
    }
    if (entry.outcome === null) refuse("outcome", "an evaluated question has an outcome");
    if (entry.passed === null) refuse("passed", "an evaluated question passed or did not");
    if ((entry.outcome === "handoff") !== (entry.handoff_cause !== null)) {
      refuse("handoff_cause", "handoff_cause is there exactly when the outcome is handoff");
    }
    if (entry.judged) {
      if (entry.outcome !== "answered") refuse("judged", "only an answer is judged");
      if (entry.reason === null) refuse("reason", "a judged answer has the sentence of the judge");
      if (entry.answer === null) refuse("answer", "a judged answer is carried by the result");
    } else if (entry.reason !== null) {
      refuse("reason", "reason is null when no model judged the answer");
    }
  });

/** `result` of a done `ai.evaluate`. */
export const aiEvaluateResultSchema = z.strictObject({
  /** The agent profile that answered; `null` when the platform's defaults did. */
  profile: z.string().min(1).max(KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH).nullable(),
  /** The model that answered the questions: the one `usage` names. */
  answer_model: z.string().min(1).max(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH),
  /** `null` when no answer was judged by a model. */
  judge_model: z.string().min(1).max(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH).nullable(),
  results: z.array(aiEvaluateResultEntrySchema).min(1).max(KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS),
});

/** The text a fix proposes for an item: a question and an answer, both whole. */
const fixText = {
  question,
  /** It has the limit of an answer, and is never `null`. */
  answer: z.string().min(1).max(KNOWLEDGE_ANSWER_MAX_LENGTH),
};

/**
 * What a finding of the auditor proposes: one of two shapes, by `kind`. A
 * proposal and nothing more: the harness writes it nowhere.
 */
export const aiAuditFixSchema = z.discriminatedUnion("kind", [
  /** The new text of one item. */
  z.strictObject({
    kind: z.literal("rewrite"),
    item_id: uuid,
    ...fixText,
  }),
  /**
   * One unified text for the item that stays; the others would be archived.
   * The item that stays is not one of them, and none of them comes twice.
   */
  z
    .strictObject({
      kind: z.literal("merge"),
      keep_item_id: uuid,
      archive_item_ids: z
        .array(uuid)
        .min(1)
        .max(KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS)
        .refine(distinctIds, { message: "archive_item_ids does not carry the same id twice" }),
      ...fixText,
    })
    .refine((fix) => disjointIds([fix.keep_item_id], fix.archive_item_ids), {
      path: ["keep_item_id"],
      message: "keep_item_id is not among archive_item_ids",
    }),
]);

/**
 * One finding of the auditor: a problem between items of the knowledge
 * base, and what the auditor proposes for it. It is the same object in the
 * result of `ai.audit` and as the proposal of `ai.audit_chat`.
 *
 * The rules that tie the keys, each of which the schema refuses when broken:
 *  - no `item_id` comes twice in `items`;
 *  - every item a fix names is one of `items`: the `item_id` of a rewrite,
 *    and the `keep_item_id` and each of the `archive_item_ids` of a merge.
 */
export const aiAuditFindingSchema = z
  .strictObject({
    type: z.enum(KNOWLEDGE_AUDIT_FINDING_TYPES),
    severity: z.enum(KNOWLEDGE_AUDIT_SEVERITIES),
    /** The items the finding is about, each at the version that was read. */
    items: z
      .array(aiAuditItemRefSchema)
      .min(KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS)
      .max(KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS)
      .refine((items) => distinctIds(items.map((item) => item.item_id)), {
        message: "items does not carry the same item_id twice",
      }),
    explanation: z.string().min(1).max(KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH),
    /** `null` when the auditor proposes nothing for the finding. */
    fix: aiAuditFixSchema.nullable(),
  })
  .superRefine((finding, ctx) => {
    const { fix } = finding;
    if (fix === null) return;
    const items = finding.items.map((item) => item.item_id);
    /** The id is of no item of the finding. */
    const outside = (id: string): boolean => disjointIds(items, [id]);
    const refuse = (key: string): void => {
      ctx.addIssue({
        code: "custom",
        path: ["fix", key],
        message: `${key} names only items of the finding`,
      });
    };
    if (fix.kind === "rewrite") {
      if (outside(fix.item_id)) refuse("item_id");
      return;
    }
    if (outside(fix.keep_item_id)) refuse("keep_item_id");
    if (fix.archive_item_ids.some(outside)) refuse("archive_item_ids");
  });

/** `result` of a done `ai.audit`. */
export const aiAuditResultSchema = z.strictObject({
  /**
   * How many items the report read: the published ones found in the search
   * copy at their version, and the ones in review.
   */
  audited: z.number().int().min(0),
  /** How many published items were left out: the copy does not hold them at that version. */
  skipped: z.number().int().min(0),
  /** How many groups of similar items were shown to the model. */
  groups: z.number().int().min(0),
  /** How many groups were not shown, because of the limit of groups of one report. */
  groups_left_out: z.number().int().min(0),
  /** May be empty: no problem was found between the items. */
  findings: z.array(aiAuditFindingSchema).max(KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS),
  /** How many findings were dropped, because of the limit of findings of one report. */
  findings_left_out: z.number().int().min(0),
});

/** `result` of a done `ai.audit_chat`. */
export const aiAuditChatResultSchema = z.strictObject({
  /** The answer of the auditor to the message. */
  answer: z.string().min(1).max(KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH),
  /** The items the answer is about. May be empty. No id twice. */
  cited_item_ids: z
    .array(uuid)
    .max(KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS)
    .refine(distinctIds, { message: "cited_item_ids does not carry the same id twice" }),
  /** A finding the answer proposes; `null` when it proposes none. */
  proposal: aiAuditFindingSchema.nullable(),
});

export type KnowledgeRequestKind = (typeof KNOWLEDGE_REQUEST_KINDS)[number];
export type KnowledgeIndexKind = (typeof KNOWLEDGE_INDEX_KINDS)[number];
export type KnowledgeAiKind = (typeof KNOWLEDGE_AI_KINDS)[number];
export type KnowledgeBatchKind = (typeof KNOWLEDGE_BATCH_KINDS)[number];
export type KnowledgeEvaluateMode = (typeof KNOWLEDGE_EVALUATE_MODES)[number];
export type KnowledgeEvaluateExpectation = (typeof KNOWLEDGE_EVALUATE_EXPECTATIONS)[number];
export type KnowledgeEvaluateOutcome = (typeof KNOWLEDGE_EVALUATE_OUTCOMES)[number];
export type KnowledgeEvaluateHandoffCause = (typeof KNOWLEDGE_EVALUATE_HANDOFF_CAUSES)[number];
export type KnowledgeAuditFindingType = (typeof KNOWLEDGE_AUDIT_FINDING_TYPES)[number];
export type KnowledgeAuditSeverity = (typeof KNOWLEDGE_AUDIT_SEVERITIES)[number];
export type KnowledgeAuditFixKind = (typeof KNOWLEDGE_AUDIT_FIX_KINDS)[number];
export type KnowledgeAuditChatRole = (typeof KNOWLEDGE_AUDIT_CHAT_ROLES)[number];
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
export type AiGenerateQuestionsItem = z.infer<typeof aiGenerateQuestionsItemSchema>;
export type AiGenerateQuestionsOffBase = z.infer<typeof aiGenerateQuestionsOffBaseSchema>;
export type AiGenerateQuestionsPayload = z.infer<typeof aiGenerateQuestionsPayloadSchema>;
export type AiEvaluateQuestion = z.infer<typeof aiEvaluateQuestionSchema>;
export type AiEvaluateChange = z.infer<typeof aiEvaluateChangeSchema>;
export type AiEvaluatePayload = z.infer<typeof aiEvaluatePayloadSchema>;
export type AiGeneratedQuestion = z.infer<typeof aiGeneratedQuestionSchema>;
export type AiGenerateQuestionsResult = z.infer<typeof aiGenerateQuestionsResultSchema>;
export type AiEvaluateResultEntry = z.infer<typeof aiEvaluateResultEntrySchema>;
export type AiEvaluateResult = z.infer<typeof aiEvaluateResultSchema>;
export type AiAuditItemRef = z.infer<typeof aiAuditItemRefSchema>;
export type AiAuditInReviewItem = z.infer<typeof aiAuditInReviewItemSchema>;
export type AiAuditPayload = z.infer<typeof aiAuditPayloadSchema>;
export type AiAuditChatMessage = z.infer<typeof aiAuditChatMessageSchema>;
export type AiAuditChatPayload = z.infer<typeof aiAuditChatPayloadSchema>;
export type AiAuditFix = z.infer<typeof aiAuditFixSchema>;
export type AiAuditFinding = z.infer<typeof aiAuditFindingSchema>;
export type AiAuditResult = z.infer<typeof aiAuditResultSchema>;
export type AiAuditChatResult = z.infer<typeof aiAuditChatResultSchema>;
export type KnowledgeUsage = z.infer<typeof knowledgeUsageSchema>;
export type KnowledgeRequest = z.infer<typeof knowledgeRequestSchema>;
/** A request that keeps the search copy in step. */
export type KnowledgeIndexRequest = Extract<KnowledgeRequest, { kind: KnowledgeIndexKind }>;
/** A request that calls a language model. */
export type KnowledgeAiRequest = Extract<KnowledgeRequest, { kind: KnowledgeAiKind }>;
/** A request of one of the long kinds, which travel on the batch queue. */
export type KnowledgeBatchRequest = Extract<KnowledgeRequest, { kind: KnowledgeBatchKind }>;
export type KnowledgeResult = z.infer<typeof knowledgeResultSchema>;
