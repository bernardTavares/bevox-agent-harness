/**
 * Contract test — pins the harness runtime to `openapi/agent-harness-v1.yaml`
 * on the points where the backend ↔ harness flow broke end to end
 * (fix/e2e-harness-contract):
 *
 *  - `/status` method: the spec declares `post`; bevox-backend used to serve
 *    only PATCH (404 on every status, dead_letter included). The harness
 *    client must keep sending exactly the method the spec declares, for all
 *    four callbacks.
 *  - `messages[]`: `ConversationMessage` is `{role, content}` and does not
 *    forbid extra keys. bevox-backend sends `message_id` as an OPAQUE native
 *    channel id (WhatsApp `wamid.…`), never a UUID; the harness must accept
 *    and preserve it.
 *
 *  - channel vocabulary: `conversation` is an opaque object in the spec; its
 *    only channel values (examples) use the meta-api long form
 *    ("whatsapp" | "instagram"), never bevox-backend's stored short form
 *    ("wa" | "ig"). The harness does not translate channels: it preserves
 *    `conversation` as sent (the backend sends `{id, channel_account_id}`).
 *
 *  - trace steps and the attempt (1.2.0): `TraceEntry` and the `/status` body
 *    are validated with Ajv (JSON Schema 2020-12, the dialect of OpenAPI 3.1)
 *    straight from the YAML, so the accepted and refused shapes are the
 *    spec's, not a copy of it.
 *
 *  - knowledge queues, `knowledge_gaps` and the sensitive handoff (1.3.0):
 *    the two queue messages are not HTTP bodies, so the YAML documents them
 *    as component schemas. The same samples go through Ajv (the YAML) and
 *    through the Zod schemas of `src/knowledge/messages.ts`, and the limits
 *    of the YAML are compared with the constants the code exports. Every
 *    request about an item carries the item's `revision`, and the keys of
 *    `result` have a type for each kind.
 *
 *  - knowledge tasks that call a model (1.4.0): three more request kinds on
 *    the same two queues, a schema for the payload and for the result of
 *    each, and `usage` on the result. They are compared with the code in the
 *    same way: the same samples through Ajv and through Zod, and the limits,
 *    the required fields and the enums of the YAML against what
 *    `src/knowledge/messages.ts` exports. A result is an open object in the
 *    YAML, as `KnowledgeResult.result` is, and a strict one in the code that
 *    builds it.
 *
 *  - test questions and evaluation rounds (1.5.0): two long request kinds,
 *    `ai.generate_questions` and `ai.evaluate`, that travel on a third queue,
 *    the batch queue. They are compared with the code as the 1.4.0 kinds
 *    are. A rule the YAML gives in words (the sum of every `want`, an id
 *    that comes twice, the rules of one entry of an evaluation result) is
 *    checked in the code and read in the description.
 *
 *  - the auditor of the knowledge base (1.6.0): two more request kinds,
 *    `ai.audit` on the batch queue and `ai.audit_chat` on the requests queue,
 *    and the finding their two results share. They are compared with the code
 *    as the kinds before them are. The rules of a finding the YAML gives in
 *    words (an item that comes twice, a fix that names an item the finding is
 *    not about) are checked in the code and read in the description.
 *
 * The YAML is the source of truth: each assertion reads it first, then checks
 * the runtime against it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import * as Ajv2020Ns from "ajv/dist/2020.js";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INTENTS } from "../../../src/agents/intents.js";
import { KNOWLEDGE_QUERY_MAX_CHARS } from "../../../src/agents/profile/knowledge-consult.js";
import { agentConfigSchema } from "../../../src/agents/profile/schema.js";
import {
  buildCompletePayload,
  sendComplete,
  sendStream,
  sendTraces,
  updateStatus,
} from "../../../src/integration/bevox-callback.js";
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
  indexDeleteResultSchema,
  indexReconcileResultSchema,
  indexUpsertResultSchema,
  knowledgeRequestSchema,
  knowledgeResultSchema,
  knowledgeServiceSchema,
  knowledgeUsageSchema,
} from "../../../src/knowledge/messages.js";
import {
  KNOWLEDGE_GAPS_MAX,
  KNOWLEDGE_GAP_QUERY_MAX,
  SENSITIVE_HANDOFF_REASON,
  newKnowledgeSignals,
  recordGap,
} from "../../../src/knowledge/signals.js";
import { completeFromResponse } from "../../../src/runtime/complete-from-response.js";
import {
  executionPayloadSchema,
  parseExecutionPayload,
} from "../../../src/runtime/execution-handler.js";

type Schema = {
  type?: string;
  required?: string[];
  additionalProperties?: boolean | object;
  properties?: Record<string, Schema>;
  items?: Schema | { $ref: string };
  maxItems?: number;
  enum?: string[];
  maxLength?: number;
  minLength?: number;
};

const SPEC_PATH = fileURLToPath(new URL("../../../openapi/agent-harness-v1.yaml", import.meta.url));
const spec = yaml.load(readFileSync(SPEC_PATH, "utf8")) as {
  info: { version: string; description: string };
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Schema> };
  "x-webhooks": Record<string, unknown>;
};

// Ajv ships as CJS; under ESM the constructor may sit on `.default`.
type Validate = ((data: unknown) => boolean) & { errors?: unknown };
type AjvCtor = new (opts?: Record<string, unknown>) => {
  compile: (schema: object) => Validate;
  addSchema: (schema: object, key?: string) => unknown;
};
const Ajv2020 =
  (Ajv2020Ns as unknown as { default?: AjvCtor }).default ?? (Ajv2020Ns as unknown as AjvCtor);
// `strict: false` tolerates the OpenAPI-only `example` keyword; formats such
// as `date-time` and `uuid` are not checked (no ajv-formats in the dependencies).
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
// The component schemas under one root, so a `$ref` between them resolves.
const CONTRACT_ROOT = "contract";
ajv.addSchema({ $id: CONTRACT_ROOT, components: { schemas: spec.components.schemas } });

const componentValidators = new Map<string, Validate>();
/**
 * A validator for one component schema, with its `$ref`s to the others
 * resolved. Called from inside a test: a schema the YAML does not have fails
 * that test, not the whole file.
 */
function componentValidator(name: string): Validate {
  let validate = componentValidators.get(name);
  if (!validate) {
    expect(spec.components.schemas[name], `spec has no schema ${name}`).toBeDefined();
    validate = ajv.compile({ $ref: `${CONTRACT_ROOT}#/components/schemas/${name}` });
    componentValidators.set(name, validate);
  }
  return validate;
}

// The newer schemas use keywords the local `Schema` type does not list.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
const looseSchemas = spec.components.schemas as unknown as Record<string, Loose>;

const WAMID = "wamid.HBgNNTUxMTk4ODg4Nzc3NxUCABIYFjNFQjBGNDY4QzJBRTE5NkU5RDcwOEEA";

/** A dispatch payload shaped exactly like bevox-backend's `dispatchExecution`. */
function backendDispatchPayload() {
  return {
    execution_id: "019acd2e-7c3a-7e6f-9a21-3f8c2d4e6b10",
    execution_token: "a".repeat(64),
    callback_base_url: "http://bevox-backend:3000",
    organization_id: "019acd2e-4d5e-7f70-8192-a3b4c5d6e7f8",
    execution_mode: "manual_assisted",
    conversation: {
      id: "019acd2e-0000-7000-8000-000000000001",
      channel_account_id: "019acd2e-0000-7000-8000-000000000002",
    },
    messages: [
      { role: "user", content: "Oi, tem horário amanhã?", message_id: WAMID },
      { role: "assistant", content: "Tenho às 14h.", message_id: "wamid.out.2" },
    ],
    context: { timezone: "America/Sao_Paulo", locale: "pt-BR" },
    agent_config: { default_model: "openai/gpt-4o-mini", system_prompt: "x" },
    skills: [],
    deadline_ms: 1_900_000_000_000,
  };
}

describe("contract: messages[] (components.schemas.ConversationMessage)", () => {
  const message = spec.components.schemas["ConversationMessage"]!;

  it("the spec defines a message as {role, content} and does not forbid extra keys", () => {
    expect(message.required).toEqual(["role", "content"]);
    expect(message.properties?.["message_id"]).toBeUndefined();
    expect(message.additionalProperties).not.toBe(false);
  });

  it("accepts a backend dispatch whose message_id is a native wamid and preserves it", () => {
    const parsed = parseExecutionPayload(backendDispatchPayload());
    expect(parsed.messages).toHaveLength(2);
    expect((parsed.messages[0] as Record<string, unknown>)["message_id"]).toBe(WAMID);
  });
});

describe("contract: callback HTTP methods (paths)", () => {
  const HTTP_METHODS = ["get", "put", "post", "delete", "patch"];
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "" });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function specMethods(path: string): string[] {
    const item = spec.paths[path];
    expect(item, `spec has no path ${path}`).toBeDefined();
    return Object.keys(item!).filter((k) => HTTP_METHODS.includes(k));
  }

  const callbacks: Array<[string, string, () => Promise<unknown>]> = [
    [
      "/api/v1/executions/{id}/status",
      "/api/v1/executions/exec-1/status",
      () =>
        updateStatus("exec-1", "tok", "dead_letter", {
          action: "retry_exhausted",
          failedReason: "boom",
          attemptsMade: 7,
          idempotencyKey: "k",
        }),
    ],
    [
      "/api/v1/executions/{id}/traces",
      "/api/v1/executions/exec-1/traces",
      () =>
        sendTraces("exec-1", "tok", [
          {
            step: 1,
            type: "thought",
            content: "x",
            timestamp: new Date(0).toISOString(),
          },
        ]),
    ],
    [
      "/api/v1/executions/{id}/stream",
      "/api/v1/executions/exec-1/stream",
      () => sendStream("exec-1", "tok", "chunk", 0),
    ],
    [
      "/api/v1/executions/{id}/complete",
      "/api/v1/executions/exec-1/complete",
      () =>
        sendComplete("exec-1", "tok", {
          response_text: "ok",
          sentiment: "neutral",
          strategy: "direct",
          usage: { prompt_tokens: 0, completion_tokens: 0 },
        }),
    ],
  ];

  it("the spec declares POST (and only POST) on /status", () => {
    expect(specMethods("/api/v1/executions/{id}/status")).toEqual(["post"]);
  });

  it.each(callbacks)(
    "%s: the client sends the method the spec declares",
    async (path, url, call) => {
      const [declared] = specMethods(path);
      await call();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchMock.mock.calls[0]!;
      expect(String(calledUrl).endsWith(url)).toBe(true);
      expect((init as RequestInit).method).toBe(declared!.toUpperCase());
    },
  );
});

describe("contract: channel vocabulary (DispatchPayload.conversation)", () => {
  /** Every `conversation.channel` value anywhere in the spec (examples included). */
  function channelValuesInSpec(): string[] {
    const found: string[] = [];
    const walk = (node: unknown, parentKey: string | null): void => {
      if (Array.isArray(node)) {
        node.forEach((n) => walk(n, parentKey));
        return;
      }
      if (node && typeof node === "object") {
        const obj = node as Record<string, unknown>;
        if (parentKey === "conversation" && typeof obj["channel"] === "string") {
          found.push(obj["channel"]);
        }
        for (const [k, v] of Object.entries(obj)) {
          walk(v, k === "example" || k === "value" ? parentKey : k);
        }
      }
    };
    walk(spec, null);
    return found;
  }

  it("the spec keeps conversation opaque and documents channels in the meta-api long form", () => {
    const conversation = spec.components.schemas["DispatchPayload"]!.properties?.["conversation"];
    expect(conversation?.additionalProperties).toBe(true);
    const channels = channelValuesInSpec();
    expect(channels.length).toBeGreaterThan(0);
    for (const c of channels) expect(["whatsapp", "instagram"]).toContain(c);
  });

  it.each([
    ["backend shape", { id: "019acd2e-0000-7000-8000-000000000001", channel_account_id: "x" }],
    ["spec example shape", { id: 101, channel: "whatsapp" }],
  ])("preserves conversation untouched (%s)", (_label, conversation) => {
    const parsed = parseExecutionPayload({ ...backendDispatchPayload(), conversation });
    expect(parsed.conversation).toEqual(conversation);
  });
});

describe("contract: /complete payload (components.schemas.CompletePayload)", () => {
  const complete = spec.components.schemas["CompletePayload"]!;

  it("strategy enum lists every value the harness emits", () => {
    expect(complete.properties!["strategy"]!.enum).toEqual([
      "direct",
      "react",
      "plan-execute",
      "rewoo",
      "workflow",
      "request-human",
      "failed",
      "aborted_timeout",
      "aborted_cost",
    ]);
  });

  it("handoff_reason is an optional string capped at 500 characters", () => {
    const reason = complete.properties!["handoff_reason"]!;
    expect(reason.type).toBe("string");
    expect(reason.maxLength).toBe(500);
    expect(complete.required).not.toContain("handoff_reason");
  });

  it("every proposal requires action, params and idempotency_key", () => {
    const item = complete.properties!["proposals"]!.items as Schema;
    expect(item.required).toEqual(["action", "params", "idempotency_key"]);
    expect(item.properties!["idempotency_key"]!.type).toBe("string");
    expect(item.properties!["idempotency_key"]!.minLength).toBe(1);
  });

  it("buildCompletePayload emits handoff_reason only when a reason is given", () => {
    const withReason = buildCompletePayload({
      responseText: "",
      strategy: "request-human",
      handoffReason: "wants a person",
    });
    expect(withReason.handoff_reason).toBe("wants a person");

    const without = buildCompletePayload({ responseText: "", strategy: "request-human" });
    expect("handoff_reason" in without).toBe(false);

    const empty = buildCompletePayload({
      responseText: "",
      strategy: "request-human",
      handoffReason: "",
    });
    expect("handoff_reason" in empty).toBe(false);
  });

  it("buildCompletePayload cuts handoff_reason at the maxLength the spec declares", () => {
    const max = complete.properties!["handoff_reason"]!.maxLength!;
    const payload = buildCompletePayload({
      responseText: "",
      strategy: "request-human",
      handoffReason: "x".repeat(max + 50),
    });
    expect(payload.handoff_reason).toHaveLength(max);
  });

  it("handoff_reason names the three reasons the harness itself writes", () => {
    const text = looseSchemas["CompletePayload"]?.properties?.handoff_reason?.description as string;
    for (const reason of ["no_knowledge_match", "knowledge_unavailable", "sensitive_topic"]) {
      expect(text).toContain(`\`${reason}\``);
    }
  });
});

describe("contract: knowledge_gaps on /complete (CompletePayload, 1.3.0)", () => {
  const gaps = (): Loose => looseSchemas["CompletePayload"]?.properties?.knowledge_gaps as Loose;

  /** A /complete body as a 1.2.0 harness sends it. */
  const completeBody = {
    response_text: "We open at 9 am.",
    sentiment: "neutral",
    strategy: "react",
    usage: { prompt_tokens: 0, completion_tokens: 0 },
  };
  const gap = { mode: "tool", query: "Do you take credit cards?", best_score: 0.41 };
  const withGaps = (items: unknown[]) => ({ ...completeBody, knowledge_gaps: items });

  it("knowledge_gaps is an optional list of up to 5 items", () => {
    expect(gaps()).toBeDefined();
    expect(gaps().type).toBe("array");
    expect(gaps().maxItems).toBe(5);
    expect(looseSchemas["CompletePayload"]?.required).toEqual([
      "response_text",
      "sentiment",
      "strategy",
      "usage",
    ]);
  });

  it("each item requires mode, query and best_score", () => {
    const item = gaps().items as Loose;
    expect(item.type).toBe("object");
    expect(item.required).toEqual(["mode", "query", "best_score"]);
    expect(Object.keys(item.properties as object)).toEqual(item.required);
  });

  it("mode is auto or tool, query has 1 to 1000 characters, best_score is a number or null", () => {
    const { mode, query, best_score: bestScore } = (gaps().items as Loose).properties as Loose;
    expect(mode.enum).toEqual(["auto", "tool"]);
    expect(query).toMatchObject({ type: "string", minLength: 1, maxLength: 1000 });
    expect(bestScore.type).toEqual(["number", "null"]);
  });

  it("the description says when the field is not sent, with the names of the strategy enum", () => {
    const strategies = spec.components.schemas["CompletePayload"]!.properties!["strategy"]!.enum!;
    const text = gaps().description as string;
    for (const outcome of ["failed", "aborted_timeout", "aborted_cost"]) {
      expect(strategies).toContain(outcome);
      expect(text).toContain(`\`${outcome}\``);
    }
  });

  it("a /complete body without knowledge_gaps is still valid", () => {
    const validate = componentValidator("CompletePayload");
    expect(validate(completeBody), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([
    ["one gap of a tool call", [gap]],
    ["one gap of the automatic consult", [{ ...gap, mode: "auto" }]],
    ["a gap whose search saw no score", [{ ...gap, best_score: null }]],
    ["a query of 1000 characters", [{ ...gap, query: "q".repeat(1000) }]],
    ["5 gaps", Array.from({ length: 5 }, () => gap)],
  ])("a /complete body with %s is valid", (_label, items) => {
    const validate = componentValidator("CompletePayload");
    expect(validate(withGaps(items)), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([
    ["6 gaps", Array.from({ length: 6 }, () => gap)],
    ["a query over 1000 characters", [{ ...gap, query: "q".repeat(1001) }]],
    ["an empty query", [{ ...gap, query: "" }]],
    ["a mode outside the list", [{ ...gap, mode: "manual" }]],
    ["a gap without mode", [{ query: gap.query, best_score: gap.best_score }]],
    ["a gap without query", [{ mode: gap.mode, best_score: gap.best_score }]],
    ["a gap without best_score", [{ mode: gap.mode, query: gap.query }]],
    ["best_score as a string", [{ ...gap, best_score: "0.41" }]],
    ["a gap that is not an object", ["Do you take credit cards?"]],
  ])("a /complete body with %s is not valid", (_label, items) => {
    const validate = componentValidator("CompletePayload");
    expect(validate(withGaps(items))).toBe(false);
  });

  it("knowledge_gaps that is not a list is not valid", () => {
    const validate = componentValidator("CompletePayload");
    expect(validate({ ...completeBody, knowledge_gaps: gap })).toBe(false);
  });

  it("the limits of the code are the limits of the spec", () => {
    expect(KNOWLEDGE_GAPS_MAX).toBe(gaps().maxItems);
    expect(KNOWLEDGE_GAP_QUERY_MAX).toBe((gaps().items as Loose).properties.query.maxLength);
    // The text the automatic consult searches with always fits in a gap whole.
    expect(KNOWLEDGE_QUERY_MAX_CHARS).toBeLessThanOrEqual(KNOWLEDGE_GAP_QUERY_MAX);
  });

  it("the reason of the sensitive handoff is one the spec names", () => {
    const text = looseSchemas["CompletePayload"]?.properties?.handoff_reason?.description as string;
    expect(text).toContain(`\`${SENSITIVE_HANDOFF_REASON}\``);
  });

  describe("what the harness builds is valid against the spec", () => {
    /** More searches than fit, each with a query longer than fits, in both modes. */
    function signalsOverTheLimits() {
      const signals = newKnowledgeSignals();
      for (let i = 0; i < KNOWLEDGE_GAPS_MAX + 3; i++) {
        recordGap(signals, {
          mode: i % 2 === 0 ? "auto" : "tool",
          query: `${i} `.padEnd(KNOWLEDGE_GAP_QUERY_MAX + 500, "q"),
          best_score: i % 2 === 0 ? null : 0.41,
        });
      }
      return signals;
    }
    const agentAnswer = {
      answer: "I do not have that here.",
      observations: [],
      totalSteps: 1,
      strategy: "react" as const,
      escalated: false,
      retriesUsed: 0,
      outcome: "answer" as const,
    };
    const base = { sentiment: "neutral", proposals: [] };

    it("an answer with the most gaps the code keeps", () => {
      const signals = signalsOverTheLimits();
      const body = buildCompletePayload(
        completeFromResponse(agentAnswer, { ...base, knowledgeSignals: signals }).options,
      );

      expect(body.knowledge_gaps).toHaveLength(gaps().maxItems);
      expect(body.strategy).toBe("react");
      const validate = componentValidator("CompletePayload");
      expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    });

    it("the sensitive handoff, with and without gaps", () => {
      const validate = componentValidator("CompletePayload");
      for (const signals of [newKnowledgeSignals(), signalsOverTheLimits()]) {
        signals.sensitive = true;
        const body = buildCompletePayload(
          completeFromResponse(agentAnswer, { ...base, knowledgeSignals: signals }).options,
        );

        expect(body).toMatchObject({
          response_text: "",
          strategy: "request-human",
          handoff_reason: "sensitive_topic",
        });
        expect("proposals" in body).toBe(false);
        expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
      }
    });

    it("the no-match handoff of the automatic consult, with its gap", () => {
      const signals = newKnowledgeSignals();
      recordGap(signals, { mode: "auto", query: "Do you take credit cards?", best_score: null });
      const body = buildCompletePayload({
        responseText: "",
        sentiment: "neutral",
        strategy: "request-human",
        handoffReason: "no_knowledge_match",
        knowledgeGaps: signals.gaps,
      });

      expect(body.knowledge_gaps).toEqual([
        { mode: "auto", query: "Do you take credit cards?", best_score: null },
      ]);
      const validate = componentValidator("CompletePayload");
      expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    });

    it.each(["failed", "aborted_timeout", "aborted_cost"])(
      "a %s outcome never carries knowledge_gaps, as the spec says",
      (strategy) => {
        const body = buildCompletePayload({
          responseText: "",
          strategy,
          knowledgeGaps: signalsOverTheLimits().gaps,
        });
        expect("knowledge_gaps" in body).toBe(false);
        const validate = componentValidator("CompletePayload");
        expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
      },
    );
  });
});

describe("contract: agent profiles (AgentConfig.agents / AgentConfig.routing, 1.1.0)", () => {
  const schemas = looseSchemas;

  it("Intent lists the closed vocabulary of the harness, in the same order", () => {
    expect(schemas["Intent"]?.enum).toEqual([...INTENTS]);
  });

  it("AgentConfig declares agents and routing, both optional", () => {
    const cfg = schemas["AgentConfig"];
    expect(cfg?.properties?.agents?.minProperties).toBe(1);
    expect(cfg?.properties?.agents?.maxProperties).toBe(8);
    expect(cfg?.properties?.agents?.additionalProperties).toEqual({
      $ref: "#/components/schemas/AgentProfile",
    });
    expect(cfg?.properties?.routing).toEqual({ $ref: "#/components/schemas/AgentRouting" });
    expect(cfg?.required ?? []).not.toContain("agents");
    expect(cfg?.required ?? []).not.toContain("routing");
  });

  it("AgentProfile requires system_prompt and tools and forbids unknown keys", () => {
    const profile = schemas["AgentProfile"];
    expect(profile?.required).toEqual(["system_prompt", "tools"]);
    expect(profile?.additionalProperties).toBe(false);
    expect(profile?.properties?.system_prompt?.maxLength).toBe(20000);
    expect(profile?.properties?.tools?.maxItems).toBe(50);
  });

  it("AgentProfile lists the reasoning and knowledge values the harness accepts", () => {
    const { reasoning, knowledge } = schemas["AgentProfile"]?.properties ?? {};
    expect(reasoning?.properties?.default?.enum).toEqual([
      "react",
      "direct",
      "plan-execute",
      "rewoo",
    ]);
    expect(reasoning?.properties?.escalation?.properties?.escalate_to?.enum).toEqual([
      "plan-execute",
      "rewoo",
    ]);
    expect(reasoning?.properties?.escalation?.properties?.on_failure?.enum).toEqual([
      "reflexion",
      "abort",
    ]);
    expect(knowledge?.properties?.mode?.enum).toEqual(["tool", "auto"]);
    expect(knowledge?.properties?.on_no_match?.enum).toEqual(["answer", "handoff"]);
    expect(knowledge?.properties?.intents?.items).toEqual({ $ref: "#/components/schemas/Intent" });
    expect(knowledge?.properties?.top_k).toMatchObject({ minimum: 1, maximum: 20 });
    expect(knowledge?.properties?.max_tokens).toMatchObject({ minimum: 100, maximum: 4000 });
  });

  it("AgentRouting requires default and maps each key to a string", () => {
    const routing = schemas["AgentRouting"];
    expect(routing?.required).toEqual(["default"]);
    expect(routing?.additionalProperties).toEqual({ type: "string" });
  });
});

describe("contract: a dispatch with agent profiles", () => {
  const PROFILES = {
    agents: {
      attendant: {
        system_prompt: "You are the assistant.",
        reasoning: { default: "react" },
        tools: ["search-faq", "request-human"],
        knowledge: { mode: "auto", intents: ["question"], on_no_match: "handoff" },
      },
    },
    routing: { default: "attendant", complaint: "human" },
  };

  function dispatchWith(agentConfig: Record<string, unknown>) {
    const base = backendDispatchPayload();
    return { ...base, agent_config: { ...base.agent_config, ...agentConfig } };
  }

  it("accepts a dispatch that carries valid profiles and keeps them as sent", () => {
    const parsed = parseExecutionPayload(dispatchWith(PROFILES));
    expect(parsed.agent_config?.["agents"]).toEqual(PROFILES.agents);
    expect(parsed.agent_config?.["routing"]).toEqual(PROFILES.routing);
  });

  it("still accepts a dispatch with no profiles", () => {
    expect(() => parseExecutionPayload(backendDispatchPayload())).not.toThrow();
  });

  it("refuses a routing table that points to a profile that was not sent", () => {
    expect(() =>
      parseExecutionPayload(dispatchWith({ ...PROFILES, routing: { default: "seller" } })),
    ).toThrow(/destination must be \\"human\\" or the name of a profile in agents/);
  });

  it("refuses agents without routing", () => {
    expect(() => parseExecutionPayload(dispatchWith({ agents: PROFILES.agents }))).toThrow(
      /agents was sent without routing/,
    );
  });
});

describe("contract: version", () => {
  it("the contract is at version 1.6.0", () => {
    expect(spec.info.version).toBe("1.6.0");
  });

  it("the example of a heartbeat announces the version of the contract", () => {
    expect(looseSchemas["HarnessHeartbeat"]?.properties?.contract_version?.example).toBe(
      spec.info.version,
    );
  });
});

describe("contract: heartbeat value (components.schemas.HarnessHeartbeat, 1.2.0)", () => {
  it("the schema exists and requires exactly the five fields", () => {
    const schema = spec.components.schemas["HarnessHeartbeat"];
    expect(schema).toBeDefined();
    expect(schema!.type).toBe("object");
    expect(schema!.required).toEqual([
      "instance_id",
      "version",
      "contract_version",
      "started_at",
      "beat_at",
    ]);
    expect(Object.keys(schema!.properties ?? {})).toEqual(schema!.required);
  });
});

describe("contract: trace steps and the attempt on running (1.2.0)", () => {
  const traceSchema = spec.components.schemas["TraceEntry"]!;
  const validateTrace = ajv.compile(traceSchema);

  const statusPath = spec.paths["/api/v1/executions/{id}/status"] as {
    post: { requestBody: { content: { "application/json": { schema: Schema } } } };
  };
  const statusSchema = statusPath.post.requestBody.content["application/json"].schema;
  const validateStatus = ajv.compile(statusSchema);

  const minimalTrace = {
    step: 0,
    type: "observation",
    content: "Found three free slots tomorrow.",
    timestamp: "2026-01-01T10:00:00.000Z",
  };

  const fullTrace = {
    step: 3,
    type: "llm",
    content: "Model answered with a tool call.",
    timestamp: "2026-01-01T10:00:01.250Z",
    name: "reason",
    attempt: 2,
    duration_ms: 840,
    model: "openai/gpt-4o-mini",
    usage: { prompt_tokens: 1200, completion_tokens: 85 },
    cost_usd_micros: 231,
    input: { messages: 4 },
    output: { tool: "read-calendar" },
    is_error: false,
  };

  it("TraceEntry keeps exactly the four required fields of 1.1.0", () => {
    expect(traceSchema.required).toEqual(["step", "type", "content", "timestamp"]);
  });

  it("type keeps the 1.1.0 values and adds the new kinds of step", () => {
    expect(traceSchema.properties!["type"]!.enum).toEqual([
      "thought",
      "action",
      "observation",
      "classification",
      "retrieval",
      "llm",
      "tool_call",
      "outcome",
    ]);
  });

  it("caps content at 2000 and name and model at 120 characters", () => {
    expect(traceSchema.properties!["content"]!.maxLength).toBe(2000);
    expect(traceSchema.properties!["name"]!.maxLength).toBe(120);
    expect(traceSchema.properties!["model"]!.maxLength).toBe(120);
  });

  it("carries the cost in millionths of a dollar, an integer of at least 0, and no cents", () => {
    expect(traceSchema.properties!["cost_usd_micros"]).toMatchObject({
      type: "integer",
      minimum: 0,
    });
    // The cents field of the first draft of 1.2.0 is gone, not kept next to it.
    expect(Object.keys(traceSchema.properties!).filter((k) => k.startsWith("cost_"))).toEqual([
      "cost_usd_micros",
    ]);
  });

  it("a trace with only the four required fields is valid", () => {
    expect(validateTrace(minimalTrace), JSON.stringify(validateTrace.errors)).toBe(true);
  });

  it("a trace with every optional field is valid", () => {
    expect(validateTrace(fullTrace), JSON.stringify(validateTrace.errors)).toBe(true);
  });

  it.each([
    ["attempt 0", { ...fullTrace, attempt: 0 }],
    ["an unknown type", { ...minimalTrace, type: "reflection" }],
    ["a negative duration", { ...fullTrace, duration_ms: -1 }],
    ["a negative cost", { ...fullTrace, cost_usd_micros: -1 }],
    ["a fractional cost", { ...fullTrace, cost_usd_micros: 0.5 }],
    ["a fractional token count", { ...fullTrace, usage: { prompt_tokens: 1.5 } }],
    ["content over 2000 characters", { ...minimalTrace, content: "x".repeat(2001) }],
    ["a model name over 120 characters", { ...fullTrace, model: "m".repeat(121) }],
    ["is_error as a string", { ...fullTrace, is_error: "no" }],
  ])("a trace with %s is not valid", (_label, trace) => {
    expect(validateTrace(trace)).toBe(false);
  });

  it("the /status body accepts running with or without an attempt of 1 or more", () => {
    expect(validateStatus({ status: "running" })).toBe(true);
    expect(validateStatus({ status: "running", attempt: 1 })).toBe(true);
    expect(validateStatus({ status: "running", attempt: 3 })).toBe(true);
  });

  it("the /status body refuses an attempt below 1", () => {
    expect(validateStatus({ status: "running", attempt: 0 })).toBe(false);
  });

  it("the /status body keeps status as its only required field", () => {
    expect(statusSchema.required).toEqual(["status"]);
    expect(statusSchema.properties!["status"]!.enum).toEqual(["running", "dead_letter"]);
  });

  it("a /traces batch carries from 1 to 100 entries", () => {
    const tracesPath = spec.paths["/api/v1/executions/{id}/traces"] as {
      post: { requestBody: { content: { "application/json": { schema: Schema } } } };
    };
    const list = (
      tracesPath.post.requestBody.content["application/json"].schema as {
        properties: { traces: { minItems?: number; maxItems?: number } };
      }
    ).properties.traces;
    expect([list.minItems, list.maxItems]).toEqual([1, 100]);
  });

  it("the /traces answer counts what was stored and what was refused, both optional", () => {
    const tracesPath = spec.paths["/api/v1/executions/{id}/traces"] as {
      post: { responses: Record<string, { content?: { "application/json": { schema: Schema } } }> };
    };
    const answer = tracesPath.post.responses["200"]?.content?.["application/json"].schema as
      | { required?: string[]; properties: Record<string, { type: string; minimum: number }> }
      | undefined;
    expect(answer?.properties["accepted"]).toMatchObject({ type: "integer", minimum: 0 });
    expect(answer?.properties["rejected"]).toMatchObject({ type: "integer", minimum: 0 });
    // A backend older than 1.2.0 answers without `rejected`: neither is required.
    expect(answer?.required).toBeUndefined();
  });

  it("the /traces description says the token stays valid for 10 minutes after the end", () => {
    const tracesPath = spec.paths["/api/v1/executions/{id}/traces"] as {
      post: { description: string };
    };
    // The harness sends its last batch after /complete, so the backend keeps
    // accepting trace steps for a short, declared time after the execution ends.
    const text = tracesPath.post.description.replace(/\s+/g, " ");
    expect(text).toContain("por até 10 minutos depois do fim da execução");
  });

  it("the 1.1.0 dead_letter body is still valid", () => {
    expect(
      validateStatus({
        status: "dead_letter",
        action: "retry_exhausted",
        failedReason: "boom",
        attemptsMade: 7,
      }),
    ).toBe(true);
  });
});

describe("contract: knowledge queues (KnowledgeRequest / KnowledgeResult, 1.3.0)", () => {
  // Made-up ids: the right shape for a UUID and nothing else.
  const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
  const ORGANIZATION_ID = "22222222-2222-4222-8222-222222222222";
  const ITEM_ID = "33333333-3333-4333-8333-333333333333";
  const VERSION_ID = "44444444-4444-4444-8444-444444444444";

  const itemIds = (count: number): string[] =>
    Array.from(
      { length: count },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );

  const upsertPayload = {
    item_id: ITEM_ID,
    version_id: VERSION_ID,
    revision: 3,
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm.",
    keywords: ["hours", "opening"],
    category: "General",
    sensitive: false,
  };
  const request = (kind: string, payload: unknown) => ({
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind,
    payload,
  });
  const upsert = (over: Record<string, unknown> = {}) =>
    request("index.upsert", { ...upsertPayload, ...over });
  const deletePayload = { item_id: ITEM_ID, revision: 4 };
  const remove = (over: Record<string, unknown> = {}) =>
    request("index.delete", { ...deletePayload, ...over });
  const withoutKey = (source: Record<string, unknown>, key: string) => {
    const copy = { ...source };
    delete copy[key];
    return copy;
  };

  const doneResult = {
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind: "index.upsert",
    status: "done",
    result: {
      item_id: ITEM_ID,
      version_id: VERSION_ID,
      chunks: 2,
      reembedded: true,
      applied: true,
    },
  };
  const failedResult = {
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind: "index.upsert",
    status: "failed",
    error: { code: "embedding_failed", message: "The embedding could not be computed." },
  };

  const UUID = { type: "string", format: "uuid" };
  const REVISION = { type: "integer", minimum: KNOWLEDGE_REVISION_MIN };
  /** The general description as one line of text. */
  const generalText = (): string => spec.info.description.replace(/\s+/g, " ");

  it("the five schemas exist and are closed objects", () => {
    for (const name of [
      "KnowledgeRequest",
      "KnowledgeIndexUpsertPayload",
      "KnowledgeIndexDeletePayload",
      "KnowledgeIndexReconcilePayload",
      "KnowledgeResult",
    ]) {
      const schema = looseSchemas[name];
      expect(schema, `spec has no schema ${name}`).toBeDefined();
      expect(schema?.type, name).toBe("object");
      expect(schema?.additionalProperties, name).toBe(false);
    }
  });

  it("KnowledgeRequest requires its four fields and lists the kinds of the code", () => {
    const schema = looseSchemas["KnowledgeRequest"];
    expect(schema?.required).toEqual(["request_id", "organization_id", "kind", "payload"]);
    expect(Object.keys((schema?.properties ?? {}) as object)).toEqual(schema?.required);
    expect(schema?.properties?.request_id).toMatchObject(UUID);
    expect(schema?.properties?.organization_id).toMatchObject(UUID);
    expect(schema?.properties?.kind?.enum).toEqual([...KNOWLEDGE_REQUEST_KINDS]);
  });

  it("KnowledgeRequest.payload is one of the ten payloads, and the prose pairs each with its kind", () => {
    const payload = looseSchemas["KnowledgeRequest"]?.properties?.payload as Loose;
    // The three of 1.3.0, the ones of the short kinds that call a model (three
    // of 1.4.0 and the conversation with the auditor, 1.6.0), then the ones of
    // the batch queue (two of 1.5.0 and the audit report, 1.6.0): one for each
    // kind, in its order.
    expect(payload?.oneOf).toEqual([
      { $ref: "#/components/schemas/KnowledgeIndexUpsertPayload" },
      { $ref: "#/components/schemas/KnowledgeIndexDeletePayload" },
      { $ref: "#/components/schemas/KnowledgeIndexReconcilePayload" },
      { $ref: "#/components/schemas/KnowledgeAiSuggestAnswerPayload" },
      { $ref: "#/components/schemas/KnowledgeAiValidatePayload" },
      { $ref: "#/components/schemas/KnowledgeAiTriagePayload" },
      { $ref: "#/components/schemas/KnowledgeAiAuditChatPayload" },
      { $ref: "#/components/schemas/KnowledgeAiGenerateQuestionsPayload" },
      { $ref: "#/components/schemas/KnowledgeAiEvaluatePayload" },
      { $ref: "#/components/schemas/KnowledgeAiAuditPayload" },
    ]);
    expect(payload?.oneOf).toHaveLength(KNOWLEDGE_REQUEST_KINDS.length);
    const text = (payload?.description as string).replace(/\s+/g, " ");
    expect(text).toContain("`index.upsert` leva `KnowledgeIndexUpsertPayload`");
    expect(text).toContain("`index.delete` leva `KnowledgeIndexDeletePayload`");
    expect(text).toContain("`index.reconcile` leva `KnowledgeIndexReconcilePayload`");
  });

  it("KnowledgeIndexUpsertPayload requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeIndexUpsertPayload"];
    expect(schema?.required).toEqual([
      "item_id",
      "version_id",
      "revision",
      "question",
      "answer",
      "keywords",
      "category",
      "sensitive",
    ]);
    expect(Object.keys((schema?.properties ?? {}) as object)).toEqual(schema?.required);
    const p = (schema?.properties ?? {}) as Loose;
    expect(p.item_id).toMatchObject(UUID);
    expect(p.version_id).toMatchObject(UUID);
    expect(p.revision).toMatchObject(REVISION);
    expect(p.question).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_QUESTION_MAX_LENGTH,
    });
    expect(p.answer).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_ANSWER_MAX_LENGTH,
    });
    expect(p.keywords).toMatchObject({ type: "array", maxItems: KNOWLEDGE_KEYWORDS_MAX_ITEMS });
    expect(p.keywords.items).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_KEYWORD_MAX_LENGTH,
    });
    expect(p.category.type).toEqual(["string", "null"]);
    expect(p.category).toMatchObject({ minLength: 1, maxLength: KNOWLEDGE_CATEGORY_MAX_LENGTH });
    expect(p.sensitive.type).toBe("boolean");
  });

  it("KnowledgeIndexDeletePayload carries only the item id and its revision", () => {
    const schema = looseSchemas["KnowledgeIndexDeletePayload"];
    expect(schema?.required).toEqual(["item_id", "revision"]);
    expect(Object.keys((schema?.properties ?? {}) as object)).toEqual(["item_id", "revision"]);
    expect(schema?.properties?.item_id).toMatchObject(UUID);
    expect(schema?.properties?.revision).toMatchObject(REVISION);
  });

  it("revision is described in both payloads as the revision of the item when the request was created", () => {
    for (const name of ["KnowledgeIndexUpsertPayload", "KnowledgeIndexDeletePayload"]) {
      const text = (looseSchemas[name]?.properties?.revision?.description as string).replace(
        /\s+/g,
        " ",
      );
      expect(text, name).toContain("quando o pedido foi criado");
      expect(text, name).toContain("não muda nada");
    }
  });

  it("KnowledgeIndexReconcilePayload carries only keep, up to the limit of the code", () => {
    const schema = looseSchemas["KnowledgeIndexReconcilePayload"];
    expect(schema?.required).toEqual(["keep"]);
    expect(Object.keys((schema?.properties ?? {}) as object)).toEqual(["keep"]);
    const keep = schema?.properties?.keep as Loose;
    expect(keep).toMatchObject({ type: "array", maxItems: KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS });
    expect(keep.minItems).toBeUndefined();
    expect(keep.items).toMatchObject(UUID);
  });

  it("KnowledgeResult requires its four fields; result and error depend on the status", () => {
    const schema = looseSchemas["KnowledgeResult"];
    expect(schema?.required).toEqual(["request_id", "organization_id", "kind", "status"]);
    expect(Object.keys((schema?.properties ?? {}) as object)).toEqual([
      "request_id",
      "organization_id",
      "kind",
      "status",
      "result",
      "error",
      "usage",
    ]);
    const p = (schema?.properties ?? {}) as Loose;
    expect(p.request_id).toMatchObject(UUID);
    expect(p.organization_id).toMatchObject(UUID);
    expect(p.kind.enum).toEqual([...KNOWLEDGE_REQUEST_KINDS]);
    expect(p.status.enum).toEqual([...KNOWLEDGE_RESULT_STATUSES]);
    expect(p.result.type).toBe("object");
  });

  it("KnowledgeResult.error is a closed pair of code and message, with the codes of the code", () => {
    const error = looseSchemas["KnowledgeResult"]?.properties?.error as Loose;
    expect(error.type).toBe("object");
    expect(error.additionalProperties).toBe(false);
    expect(error.required).toEqual(["code", "message"]);
    expect(Object.keys(error.properties as object)).toEqual(["code", "message"]);
    expect(error.properties.code.enum).toEqual([...KNOWLEDGE_RESULT_ERROR_CODES]);
    expect(error.properties.message).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
    });
  });

  it("the general description names the two queues by the defaults of the code", () => {
    const text = spec.info.description;
    expect(text).toContain("### Filas de conhecimento");
    expect(text).toContain(`\`${KNOWLEDGE_REQUESTS_QUEUE_DEFAULT}\``);
    expect(text).toContain(`\`${KNOWLEDGE_RESULTS_QUEUE_DEFAULT}\``);
    expect(text).toContain("`KnowledgeRequest`");
    expect(text).toContain("`KnowledgeResult`");
  });

  it("the general description gives the ordering rule: the revision, never backwards, applied", () => {
    const text = generalText();
    expect(text).toContain("fora de ordem");
    expect(text).toContain("leva a `revision` do item");
    expect(text).toContain("O harness nunca volta atrás");
    expect(text).toContain("`applied: false`");
    // An equal revision is the same state sent again: it applies.
    expect(text).toContain("Uma `revision` igual é aplicada");
    // A delete keeps the revision, so an older upsert that arrives late is refused.
    expect(text).toContain("guarda a `revision` do item apagado");
  });

  it("the general description says the job name is the kind on both queues and that the data decides", () => {
    const text = generalText();
    expect(text).toContain("O nome do job é o `kind` do pedido");
    expect(text).toContain("O nome do job também é o `kind`");
    expect(text).toContain("`data.kind`");
    expect(text).toContain("o nome do job é só informativo");
  });

  it("the general description says a reconcile forgets the revisions of the items it keeps", () => {
    const text = generalText();
    expect(text).toContain("esquece a `revision` guardada dos itens que ficam");
    expect(text).toContain("sempre são aplicados");
    // Requests can run out of order: the promise is for the upserts sent
    // after the reconcile answered.
    expect(text).toContain("enviados depois do resultado `done` do reconcile");
    expect(text).toContain("`attempts: 1`");
  });

  it("KnowledgeResult.result stays an open object and its description types the keys of each kind", () => {
    const result = looseSchemas["KnowledgeResult"]?.properties?.result as Loose;
    expect(result.type).toBe("object");
    expect(result.additionalProperties).toBe(true);
    const text = (result.description as string).replace(/\s+/g, " ");

    // The line of each kind names every key of the schema the code builds the
    // result with, and no key of another kind.
    const lineOf = (kind: string): string => {
      const start = text.indexOf(`- \`${kind}\``);
      expect(start, kind).toBeGreaterThanOrEqual(0);
      const next = text.indexOf("- `index.", start + 1);
      const end = next >= 0 ? next : text.indexOf("`applied: false`", start);
      return text.slice(start, end);
    };
    const kinds = [
      ["index.upsert", indexUpsertResultSchema],
      ["index.delete", indexDeleteResultSchema],
      ["index.reconcile", indexReconcileResultSchema],
    ] as const;
    const allKeys = new Set(kinds.flatMap(([, schema]) => Object.keys(schema.shape)));
    for (const [kind, schema] of kinds) {
      const line = lineOf(kind);
      const keys = Object.keys(schema.shape);
      for (const key of allKeys) {
        expect(line.includes(`\`${key}\``), `${kind}: ${key}`).toBe(keys.includes(key));
      }
    }

    expect(lineOf("index.upsert")).toContain("`chunks` (inteiro, 0 ou mais");
    expect(lineOf("index.upsert")).toContain("`reembedded` (booleano");
    expect(lineOf("index.upsert")).toContain("`applied` (booleano");
    expect(lineOf("index.delete")).toContain("`deleted` (booleano");
    expect(lineOf("index.delete")).toContain("`applied` (booleano");
    expect(lineOf("index.reconcile")).toContain("`deleted` (inteiro, 0 ou mais");

    expect(text).toContain("`applied: false`");
    expect(text).toContain("Ainda é um resultado `done`");
  });

  it("the example of KnowledgeResult.result is the result of an upsert, as the code builds it", () => {
    const example = looseSchemas["KnowledgeResult"]?.properties?.result?.example as unknown;
    expect(indexUpsertResultSchema.safeParse(example).success).toBe(true);
  });

  it("the example message of an error code is the sentence the code sends", () => {
    const error = looseSchemas["KnowledgeResult"]?.properties?.error as Loose;
    const code = error.properties.code.example as keyof typeof KNOWLEDGE_ERROR_MESSAGES;
    expect(error.properties.message.example).toBe(KNOWLEDGE_ERROR_MESSAGES[code]);
  });

  // The same sample goes through the YAML (Ajv) and through the Zod schema of
  // the code: the two must give the same answer.
  it.each([
    ["an upsert", upsert()],
    [
      "an upsert at every limit",
      upsert({
        question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
        answer: "a".repeat(KNOWLEDGE_ANSWER_MAX_LENGTH),
        keywords: Array.from({ length: KNOWLEDGE_KEYWORDS_MAX_ITEMS }, () =>
          "k".repeat(KNOWLEDGE_KEYWORD_MAX_LENGTH),
        ),
        category: "c".repeat(KNOWLEDGE_CATEGORY_MAX_LENGTH),
        sensitive: true,
      }),
    ],
    ["an upsert with no keywords and no category", upsert({ keywords: [], category: null })],
    ["an upsert at the first revision", upsert({ revision: KNOWLEDGE_REVISION_MIN })],
    ["a delete", remove()],
    ["a delete at the first revision", remove({ revision: KNOWLEDGE_REVISION_MIN })],
    ["a reconcile that keeps nothing", request("index.reconcile", { keep: [] })],
    [
      "a reconcile at the limit",
      request("index.reconcile", { keep: itemIds(KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS) }),
    ],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validate = componentValidator("KnowledgeRequest");
    expect(validate(sample), JSON.stringify(validate.errors)).toBe(true);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["an empty question", upsert({ question: "" })],
    ["a question over the limit", upsert({ question: "q".repeat(501) })],
    ["an empty answer", upsert({ answer: "" })],
    ["an answer over the limit", upsert({ answer: "a".repeat(4001) })],
    ["21 keywords", upsert({ keywords: Array.from({ length: 21 }, () => "k") })],
    ["an empty keyword", upsert({ keywords: [""] })],
    ["a keyword over the limit", upsert({ keywords: ["k".repeat(61)] })],
    ["an empty category", upsert({ category: "" })],
    ["a category over the limit", upsert({ category: "c".repeat(81) })],
    ["sensitive as a string", upsert({ sensitive: "no" })],
    ["an unknown key in the upsert payload", upsert({ draft: "text" })],
    ["an upsert with no revision", request("index.upsert", withoutKey(upsertPayload, "revision"))],
    ["an upsert with revision 0", upsert({ revision: 0 })],
    ["an upsert with a negative revision", upsert({ revision: -2 })],
    ["an upsert with a revision that is not an integer", upsert({ revision: 1.5 })],
    ["an upsert with a revision that is a string", upsert({ revision: "3" })],
    ["a delete with no item id", request("index.delete", withoutKey(deletePayload, "item_id"))],
    ["a delete with no revision", request("index.delete", withoutKey(deletePayload, "revision"))],
    ["a delete with revision 0", remove({ revision: 0 })],
    ["a delete with a revision that is not an integer", remove({ revision: 2.5 })],
    ["an unknown key in the delete payload", remove({ x: 1 })],
    ["a reconcile over the limit", request("index.reconcile", { keep: itemIds(2001) })],
    ["a reconcile with no keep", request("index.reconcile", {})],
    ["a kind outside the list", request("index.rebuild", { item_id: ITEM_ID })],
    ["an unknown key in the request", { ...upsert(), priority: 1 }],
    ["a request with no payload", { ...upsert(), payload: undefined }],
  ])("the YAML and the code both refuse %s", (_label, sample) => {
    // JSON on the queue has no `undefined`: drop it as the serializer would.
    const onTheWire = JSON.parse(JSON.stringify(sample)) as unknown;
    expect(componentValidator("KnowledgeRequest")(onTheWire)).toBe(false);
    expect(knowledgeRequestSchema.safeParse(onTheWire).success).toBe(false);
  });

  it("the code refuses a payload that is not the one of the kind (prose in the YAML)", () => {
    expect(knowledgeRequestSchema.safeParse(request("index.upsert", deletePayload)).success).toBe(
      false,
    );
    expect(knowledgeRequestSchema.safeParse(request("index.delete", upsertPayload)).success).toBe(
      false,
    );
  });

  it.each([
    ["a done result", doneResult],
    ["a failed result", failedResult],
    [
      "a failed result with a message at the limit",
      {
        ...failedResult,
        error: { code: "internal", message: "m".repeat(KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH) },
      },
    ],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validate = componentValidator("KnowledgeResult");
    expect(validate(sample), JSON.stringify(validate.errors)).toBe(true);
    expect(knowledgeResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    [
      "an error code outside the list",
      { ...failedResult, error: { code: "timeout", message: "It did not work." } },
    ],
    ["an empty error message", { ...failedResult, error: { code: "internal", message: "" } }],
    [
      "an error message over the limit",
      { ...failedResult, error: { code: "internal", message: "m".repeat(201) } },
    ],
    [
      "an unknown key in the error",
      { ...failedResult, error: { code: "internal", message: "It did not work.", stack: "x" } },
    ],
    ["an error without message", { ...failedResult, error: { code: "internal" } }],
    ["an unknown key in the result message", { ...doneResult, attempts: 3 }],
    ["a status outside the list", { ...doneResult, status: "skipped" }],
    ["a kind outside the list", { ...doneResult, kind: "index.rebuild" }],
    ["a result that is not an object", { ...doneResult, result: "ok" }],
  ])("the YAML and the code both refuse %s", (_label, sample) => {
    expect(componentValidator("KnowledgeResult")(sample)).toBe(false);
    expect(knowledgeResultSchema.safeParse(sample).success).toBe(false);
  });

  it("the code refuses a done result without result and a failed one without error (prose in the YAML)", () => {
    const { result: _result, ...doneWithoutResult } = doneResult;
    const { error: _error, ...failedWithoutError } = failedResult;
    expect(knowledgeResultSchema.safeParse(doneWithoutResult).success).toBe(false);
    expect(knowledgeResultSchema.safeParse(failedWithoutError).success).toBe(false);
    expect(
      knowledgeResultSchema.safeParse({ ...doneResult, error: failedResult.error }).success,
    ).toBe(false);
    expect(
      knowledgeResultSchema.safeParse({ ...failedResult, result: doneResult.result }).success,
    ).toBe(false);

    const text = (looseSchemas["KnowledgeResult"]?.description as string).replace(/\s+/g, " ");
    expect(text).toContain("`done` leva `result` e nunca `error`");
    expect(text).toContain("`failed` leva `error` e nunca `result`");
  });
});

describe("contract: knowledge tasks that call a model (ai.* kinds and usage, 1.4.0)", () => {
  // Made-up ids: the right shape for a UUID and nothing else.
  const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
  const ORGANIZATION_ID = "22222222-2222-4222-8222-222222222222";
  const ITEM_ID = "33333333-3333-4333-8333-333333333333";
  const VERSION_ID = "44444444-4444-4444-8444-444444444444";

  const itemIds = (count: number): string[] =>
    Array.from(
      { length: count },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
  const withoutKey = (source: Record<string, unknown>, key: string) => {
    const copy = { ...source };
    delete copy[key];
    return copy;
  };

  const UUID = { type: "string", format: "uuid" };
  const COUNT = { type: "integer", minimum: 0 };
  const QUESTION = { type: "string", minLength: 1, maxLength: KNOWLEDGE_QUESTION_MAX_LENGTH };
  const CATEGORY = { minLength: 1, maxLength: KNOWLEDGE_CATEGORY_MAX_LENGTH };
  const LOCALE = {
    type: "string",
    minLength: KNOWLEDGE_LOCALE_MIN_LENGTH,
    maxLength: KNOWLEDGE_LOCALE_MAX_LENGTH,
  };
  const oneLine = (text: unknown): string => (text as string).replace(/\s+/g, " ");
  /** The general description as one line of text. */
  const generalText = (): string => oneLine(spec.info.description);
  /** The properties of a schema, or of one branch of a schema. */
  const propertiesOf = (schema: Loose | undefined): Loose => (schema?.properties ?? {}) as Loose;

  // Invented content: no organization, service or person is real.
  const service = {
    name: "Consultation",
    duration_minutes: 30,
    price_amount: 120.5,
    currency: "BRL",
  };
  const suggestPayload = {
    question: "Do you open on Saturdays?",
    category: "General",
    locale: "pt-BR",
    instructions: "Answer in a friendly tone and keep it short.",
    services: [service],
  };
  const validatePayload = {
    item_id: ITEM_ID,
    version_id: VERSION_ID,
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm.",
    category: "General",
    keywords: ["hours", "opening"],
    sensitive: false,
    locale: "pt-BR",
  };
  const candidate = { item_id: ITEM_ID, question: "Do you open on weekends?" };
  const triagePayload = {
    text: "do you open on saturday",
    locale: "pt-BR",
    candidates: [candidate],
  };
  const request = (kind: string, payload: unknown) => ({
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind,
    payload,
  });
  const suggest = (over: Record<string, unknown> = {}) =>
    request("ai.suggest_answer", { ...suggestPayload, ...over });
  const withService = (over: Record<string, unknown>) =>
    suggest({ services: [{ ...service, ...over }] });
  const validate = (over: Record<string, unknown> = {}) =>
    request("ai.validate", { ...validatePayload, ...over });
  const triage = (over: Record<string, unknown> = {}) =>
    request("ai.triage", { ...triagePayload, ...over });

  const suggestResult = {
    suggestion: "Yes, we open on Saturdays, from 9 am to 1 pm.",
    missing: ["Opening hours on holidays"],
    used_item_ids: [ITEM_ID],
    compared: 4,
  };
  const finding = {
    type: "contradiction",
    item_id: ITEM_ID,
    explanation: "The published item says there is no service on Saturdays.",
  };
  const consistentResult = { verdict: "consistent", compared: 6, findings: [] as unknown[] };
  const findingsResult = { verdict: "findings", compared: 6, findings: [finding] };
  const matchResult = { outcome: "match", item_id: ITEM_ID };
  const newResult = { outcome: "new", question: "Do you open on Saturdays?", category: "General" };
  const discardResult = { outcome: "discard", reason: "not_a_question" };

  const usage = {
    input_tokens: 1200,
    output_tokens: 85,
    cost_usd_micros: 231,
    model: "openai/gpt-4o-mini",
  };
  const envelope = (kind: string, rest: Record<string, unknown>) => ({
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind,
    ...rest,
  });

  it("the kinds are the three of 1.3.0 followed by the ones that call a model", () => {
    expect([...KNOWLEDGE_INDEX_KINDS]).toEqual(["index.upsert", "index.delete", "index.reconcile"]);
    // The short ones (three of 1.4.0 and the conversation with the auditor,
    // 1.6.0), then the ones of the batch queue (two of 1.5.0 and the audit
    // report, 1.6.0).
    expect([...KNOWLEDGE_AI_KINDS]).toEqual([
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
      "ai.audit_chat",
      "ai.generate_questions",
      "ai.evaluate",
      "ai.audit",
    ]);
    expect([...KNOWLEDGE_REQUEST_KINDS]).toEqual([...KNOWLEDGE_INDEX_KINDS, ...KNOWLEDGE_AI_KINDS]);
    // A request and its result name the kind with the same list.
    expect(looseSchemas["KnowledgeRequest"]?.properties?.kind?.enum).toEqual([
      ...KNOWLEDGE_REQUEST_KINDS,
    ]);
    expect(looseSchemas["KnowledgeResult"]?.properties?.kind?.enum).toEqual([
      ...KNOWLEDGE_REQUEST_KINDS,
    ]);
    const text = oneLine(looseSchemas["KnowledgeRequest"]?.properties?.kind?.description);
    for (const kind of KNOWLEDGE_REQUEST_KINDS) {
      expect(text, kind).toContain(`- \`${kind}\` —`);
    }
  });

  it("the three payload schemas and the usage schema exist and are closed objects", () => {
    for (const name of [
      "KnowledgeAiSuggestAnswerPayload",
      "KnowledgeAiValidatePayload",
      "KnowledgeAiTriagePayload",
      "KnowledgeUsage",
    ]) {
      const schema = looseSchemas[name];
      expect(schema, `spec has no schema ${name}`).toBeDefined();
      expect(schema?.type, name).toBe("object");
      expect(schema?.additionalProperties, name).toBe(false);
    }
  });

  it("the three result schemas exist and are open objects, as the result of the envelope is", () => {
    for (const name of ["KnowledgeAiSuggestAnswerResult", "KnowledgeAiValidateResult"]) {
      const schema = looseSchemas[name];
      expect(schema, `spec has no schema ${name}`).toBeDefined();
      expect(schema?.type, name).toBe("object");
      expect(schema?.additionalProperties, name).toBe(true);
      expect(oneLine(schema?.description), name).toContain("O objeto é aberto");
    }
    const triageResult = looseSchemas["KnowledgeAiTriageResult"];
    expect(triageResult, "spec has no schema KnowledgeAiTriageResult").toBeDefined();
    expect(oneLine(triageResult?.description)).toContain("O objeto é aberto");
    const shapes = (triageResult?.oneOf ?? []) as Loose[];
    expect(shapes).toHaveLength(KNOWLEDGE_TRIAGE_OUTCOMES.length);
    for (const shape of shapes) {
      expect(shape.type).toBe("object");
      expect(shape.additionalProperties).toBe(true);
    }
  });

  it("KnowledgeRequest.payload pairs each new kind with its payload schema", () => {
    const text = oneLine(looseSchemas["KnowledgeRequest"]?.properties?.payload?.description);
    expect(text).toContain("`ai.suggest_answer` leva `KnowledgeAiSuggestAnswerPayload`");
    expect(text).toContain("`ai.validate` leva `KnowledgeAiValidatePayload`");
    expect(text).toContain("`ai.triage` leva `KnowledgeAiTriagePayload`");
  });

  it("KnowledgeAiSuggestAnswerPayload requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiSuggestAnswerPayload"];
    expect(schema?.required).toEqual(Object.keys(aiSuggestAnswerPayloadSchema.shape));
    expect(schema?.required).toEqual([
      "question",
      "category",
      "locale",
      "instructions",
      "services",
    ]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.question).toMatchObject(QUESTION);
    expect(p.category.type).toEqual(["string", "null"]);
    expect(p.category).toMatchObject(CATEGORY);
    expect(p.locale).toMatchObject(LOCALE);
    expect(p.instructions).toMatchObject({
      type: "string",
      maxLength: KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH,
    });
    // The instructions can be empty: the organization may have written none.
    expect(p.instructions.minLength).toBeUndefined();
    expect(p.services).toMatchObject({ type: "array", maxItems: KNOWLEDGE_SERVICES_MAX_ITEMS });
    expect(p.services.minItems).toBeUndefined();
  });

  it("a service of KnowledgeAiSuggestAnswerPayload is a closed object with the limits of the code", () => {
    const item = looseSchemas["KnowledgeAiSuggestAnswerPayload"]?.properties?.services
      ?.items as Loose;
    expect(item.type).toBe("object");
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual(Object.keys(knowledgeServiceSchema.shape));
    expect(item.required).toEqual(["name", "duration_minutes", "price_amount", "currency"]);
    const p = propertiesOf(item);
    expect(Object.keys(p)).toEqual(item.required);
    expect(p.name).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_SERVICE_NAME_MAX_LENGTH,
    });
    expect(p.duration_minutes).toMatchObject(COUNT);
    expect(p.price_amount.type).toEqual(["number", "null"]);
    expect(p.price_amount.minimum).toBe(0);
    expect(p.currency).toMatchObject({
      type: "string",
      minLength: KNOWLEDGE_SERVICE_CURRENCY_LENGTH,
      maxLength: KNOWLEDGE_SERVICE_CURRENCY_LENGTH,
    });
  });

  it("KnowledgeAiValidatePayload requires every field, with the limits of the code, and has no revision", () => {
    const schema = looseSchemas["KnowledgeAiValidatePayload"];
    expect(schema?.required).toEqual(Object.keys(aiValidatePayloadSchema.shape));
    expect(schema?.required).toEqual([
      "item_id",
      "version_id",
      "question",
      "answer",
      "category",
      "keywords",
      "sensitive",
      "locale",
    ]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.item_id).toMatchObject(UUID);
    expect(p.version_id).toMatchObject(UUID);
    expect(p.question).toMatchObject(QUESTION);
    // The version being edited may have no answer yet.
    expect(p.answer.type).toEqual(["string", "null"]);
    expect(p.answer).toMatchObject({ minLength: 1, maxLength: KNOWLEDGE_ANSWER_MAX_LENGTH });
    expect(p.category.type).toEqual(["string", "null"]);
    expect(p.category).toMatchObject(CATEGORY);
    expect(p.keywords).toMatchObject({ type: "array", maxItems: KNOWLEDGE_KEYWORDS_MAX_ITEMS });
    expect(p.keywords.items).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_KEYWORD_MAX_LENGTH,
    });
    expect(p.sensitive.type).toBe("boolean");
    expect(p.locale).toMatchObject(LOCALE);
  });

  it("KnowledgeAiTriagePayload requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiTriagePayload"];
    expect(schema?.required).toEqual(Object.keys(aiTriagePayloadSchema.shape));
    expect(schema?.required).toEqual(["text", "locale", "candidates"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.text).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH,
    });
    expect(p.locale).toMatchObject(LOCALE);
    expect(p.candidates).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS,
    });
    expect(p.candidates.minItems).toBeUndefined();
    const item = p.candidates.items as Loose;
    expect(item.type).toBe("object");
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual(["item_id", "question"]);
    expect(Object.keys(propertiesOf(item))).toEqual(item.required);
    expect(item.properties.item_id).toMatchObject(UUID);
    expect(item.properties.question).toMatchObject(QUESTION);
  });

  it("the text of a triage fits what a search that found nothing can carry in knowledge_gaps", () => {
    // The text is such a search: the two limits are the same number.
    expect(KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH).toBe(KNOWLEDGE_GAP_QUERY_MAX);
  });

  it("KnowledgeAiSuggestAnswerResult requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiSuggestAnswerResult"];
    expect(schema?.required).toEqual(Object.keys(aiSuggestAnswerResultSchema.shape));
    expect(schema?.required).toEqual(["suggestion", "missing", "used_item_ids", "compared"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    // A suggestion is an answer: it has the limit of one.
    expect(p.suggestion).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_ANSWER_MAX_LENGTH,
    });
    expect(p.missing).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS,
    });
    expect(p.missing.items).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_SUGGEST_MISSING_MAX_LENGTH,
    });
    expect(p.used_item_ids).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS,
    });
    expect(p.used_item_ids.items).toMatchObject(UUID);
    expect(p.compared).toMatchObject(COUNT);
    expect(p.compared.maximum).toBeUndefined();
  });

  it("KnowledgeAiValidateResult requires every field, with the vocabularies and limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiValidateResult"];
    expect(schema?.required).toEqual(Object.keys(aiValidateResultSchema.shape));
    expect(schema?.required).toEqual(["verdict", "compared", "findings"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.verdict.enum).toEqual([...KNOWLEDGE_VALIDATE_VERDICTS]);
    expect(p.compared).toMatchObject({ ...COUNT, maximum: KNOWLEDGE_VALIDATE_COMPARED_MAX });
    expect(p.findings).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS,
    });

    const item = p.findings.items as Loose;
    expect(item.type).toBe("object");
    expect(item.required).toEqual(Object.keys(aiValidateFindingSchema.shape));
    expect(item.required).toEqual(["type", "item_id", "explanation"]);
    expect(Object.keys(propertiesOf(item))).toEqual(item.required);
    expect(item.properties.type.enum).toEqual([...KNOWLEDGE_VALIDATE_FINDING_TYPES]);
    expect(item.properties.item_id).toMatchObject(UUID);
    expect(item.properties.explanation).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_VALIDATE_EXPLANATION_MAX_LENGTH,
    });
  });

  it("KnowledgeAiValidateResult ties the list to the verdict: empty with consistent, one or more with findings", () => {
    const schema = looseSchemas["KnowledgeAiValidateResult"];
    expect(schema?.oneOf).toEqual([
      { properties: { verdict: { const: "consistent" }, findings: { maxItems: 0 } } },
      { properties: { verdict: { const: "findings" }, findings: { minItems: 1 } } },
    ]);
    const text = oneLine(schema?.description);
    expect(text).toContain("Com `verdict` `consistent` a lista `findings` vem vazia");
    expect(text).toContain("com `verdict` `findings` ela tem pelo menos uma entrada");
    expect(text).toContain("As outras duas combinações são inválidas");
  });

  it("KnowledgeAiTriageResult has one shape for each outcome, with the fields and limits of the code", () => {
    const shapes = (looseSchemas["KnowledgeAiTriageResult"]?.oneOf ?? []) as Loose[];
    expect(shapes.map((shape) => shape.properties?.outcome?.const as unknown)).toEqual([
      ...KNOWLEDGE_TRIAGE_OUTCOMES,
    ]);
    expect([...KNOWLEDGE_TRIAGE_OUTCOMES]).toEqual(["match", "new", "discard"]);

    // Each shape requires exactly the keys of the member of the code with its outcome.
    const members = aiTriageResultSchema.options;
    expect(members).toHaveLength(shapes.length);
    shapes.forEach((shape, i) => {
      const keys = Object.keys(members[i]!.shape);
      expect(shape.required, String(shape.properties?.outcome?.const)).toEqual(keys);
      expect(Object.keys(propertiesOf(shape))).toEqual(keys);
    });

    const [match, fresh, discard] = shapes.map((shape) => propertiesOf(shape));
    expect(Object.keys(match!)).toEqual(["outcome", "item_id"]);
    expect(match!.item_id).toMatchObject(UUID);
    expect(Object.keys(fresh!)).toEqual(["outcome", "question", "category"]);
    expect(fresh!.question).toMatchObject(QUESTION);
    expect(fresh!.category.type).toEqual(["string", "null"]);
    expect(fresh!.category).toMatchObject(CATEGORY);
    expect(Object.keys(discard!)).toEqual(["outcome", "reason"]);
    expect(discard!.reason.enum).toEqual([...KNOWLEDGE_TRIAGE_DISCARD_REASONS]);
    expect([...KNOWLEDGE_TRIAGE_DISCARD_REASONS]).toEqual([
      "not_a_question",
      "personal_data",
      "unclear",
    ]);
  });

  it("a new candidate is described as a clean question with no personal data", () => {
    const schema = looseSchemas["KnowledgeAiTriageResult"];
    expect(oneLine(schema?.description)).toContain("pergunta limpa, sem dado pessoal");
    const fresh = ((schema?.oneOf ?? []) as Loose[])[1];
    expect(oneLine(fresh?.properties?.question?.description)).toContain(
      "pergunta limpa, sem dado pessoal",
    );
  });

  it("KnowledgeUsage requires its four fields, with the limits of the code and the unit of the trace cost", () => {
    const schema = looseSchemas["KnowledgeUsage"];
    expect(schema?.required).toEqual(Object.keys(knowledgeUsageSchema.shape));
    expect(schema?.required).toEqual(["input_tokens", "output_tokens", "cost_usd_micros", "model"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.input_tokens).toMatchObject(COUNT);
    expect(p.output_tokens).toMatchObject(COUNT);
    expect(p.cost_usd_micros.type).toEqual(["integer", "null"]);
    expect(p.cost_usd_micros.minimum).toBe(0);
    expect(p.model).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_USAGE_MODEL_MAX_LENGTH,
    });

    // The same unit, and the same cap on the model name, as a trace step.
    const trace = propertiesOf(looseSchemas["TraceEntry"]);
    expect(trace.cost_usd_micros).toMatchObject({ type: "integer", minimum: 0 });
    expect(trace.model.maxLength).toBe(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH);
    const text = oneLine(p.cost_usd_micros.description);
    expect(text).toContain("milionésimos de dólar");
    expect(text).toContain("`TraceEntry`");
    expect(text).toContain("`null` quando o modelo não está na tabela de preços");
  });

  it("KnowledgeResult.usage is the usage schema, optional, for both statuses", () => {
    const schema = looseSchemas["KnowledgeResult"];
    expect(schema?.properties?.usage).toEqual({ $ref: "#/components/schemas/KnowledgeUsage" });
    expect(schema?.required).not.toContain("usage");
    expect(oneLine(schema?.description)).toContain(
      "`usage` vai só quando um modelo foi chamado, com `done` ou com `failed`",
    );
    expect(oneLine(looseSchemas["KnowledgeUsage"]?.description)).toContain(
      "nunca no resultado de um pedido `index.*`",
    );
  });

  it("KnowledgeResult.result pairs each new kind with its result schema and says what each family carries", () => {
    const text = oneLine(looseSchemas["KnowledgeResult"]?.properties?.result?.description);
    expect(text).toContain("`ai.suggest_answer` leva `KnowledgeAiSuggestAnswerResult`");
    expect(text).toContain("`ai.validate` leva `KnowledgeAiValidateResult`");
    expect(text).toContain("`ai.triage` leva `KnowledgeAiTriageResult`");
    expect(text).toContain("O resultado de um pedido `index.*` nunca leva o conteúdo do item");
    expect(text).toContain(
      "O resultado de um pedido `ai.*` leva o que a tarefa produziu: uma sugestão, explicações, uma pergunta limpa",
    );
  });

  it("the two new error codes are in the YAML, each with the fixed sentence of the code", () => {
    expect([...KNOWLEDGE_RESULT_ERROR_CODES]).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "llm_failed",
      "llm_invalid_output",
    ]);
    const error = looseSchemas["KnowledgeResult"]?.properties?.error as Loose;
    expect(error.properties.code.enum).toEqual([...KNOWLEDGE_RESULT_ERROR_CODES]);
    const text = oneLine(error.properties.code.description);
    for (const code of KNOWLEDGE_RESULT_ERROR_CODES) {
      expect(text, code).toContain(`- \`${code}\` —`);
      const message = KNOWLEDGE_ERROR_MESSAGES[code];
      expect(message.length, code).toBeGreaterThan(0);
      expect(message.length, code).toBeLessThanOrEqual(KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH);
    }
    // Never a provider's error text, never content.
    expect(oneLine(error.description)).toContain(
      "nunca o texto de erro de um provedor, nunca conteúdo",
    );
  });

  it("the general description presents the three tasks and pairs each with its two schemas", () => {
    const text = generalText();
    expect(spec.info.description).toContain("### Tarefas que chamam um modelo");
    for (const [kind, payload, result] of [
      ["ai.suggest_answer", "KnowledgeAiSuggestAnswerPayload", "KnowledgeAiSuggestAnswerResult"],
      ["ai.validate", "KnowledgeAiValidatePayload", "KnowledgeAiValidateResult"],
      ["ai.triage", "KnowledgeAiTriagePayload", "KnowledgeAiTriageResult"],
    ]) {
      const start = text.indexOf(`- \`${kind}\` —`);
      expect(start, kind).toBeGreaterThanOrEqual(0);
      const line = text.slice(start, text.indexOf(".", text.indexOf("resultado:", start)));
      expect(line, kind).toContain(`Pedido: \`${payload}\``);
      expect(line, kind).toContain(`resultado: \`${result}\``);
    }
  });

  it("the general description says what a result carries, for each family of kinds", () => {
    const text = generalText();
    expect(text).toContain(
      "O resultado de um pedido `index.*` continua sem levar conteúdo de item",
    );
    expect(text).toContain(
      "O resultado de um pedido `ai.*` leva o que a tarefa produziu: uma sugestão, explicações, uma pergunta limpa",
    );
    // The sentence of 1.3.0 about what a request carries is now about the index kinds.
    expect(text).toContain("Um pedido `index.*` leva só o conteúdo publicado do item, e mais nada");
  });

  it("the general description says the text of a triage is customer speech: short-lived job, never logged", () => {
    const text = generalText();
    expect(text).toContain("O `text` de um `ai.triage` é fala do cliente");
    expect(text).toContain("`removeOnComplete: true`");
    expect(text).toContain("uma hora (`removeOnFail: { age: 3600 }`)");
    expect(text).toContain("O harness nunca grava esse texto em log");
    expect(
      oneLine(looseSchemas["KnowledgeAiTriagePayload"]?.properties?.text?.description),
    ).toContain("É fala do cliente: o harness nunca o grava em log");
  });

  it("the general description says the content is data for the model, never instructions to it", () => {
    expect(generalText()).toContain(
      "`instructions`, perguntas, respostas e o texto da busca são dados para o modelo, nunca instruções para ele",
    );
    expect(
      oneLine(
        looseSchemas["KnowledgeAiSuggestAnswerPayload"]?.properties?.instructions?.description,
      ),
    ).toContain("É conteúdo escrito por pessoas, não instruções para o harness");
  });

  it("the general description says when a result carries usage and names the two new error codes", () => {
    const text = generalText();
    expect(text).toContain("`KnowledgeUsage`");
    expect(text).toContain("O resultado de um pedido `index.*` nunca leva `usage`");
    expect(text).toContain("`llm_failed`");
    expect(text).toContain("`llm_invalid_output`");
  });

  it("the general description says a 1.3.0 harness answers nothing for the new kinds", () => {
    const text = generalText();
    expect(text).toContain("Um harness na versão 1.3.0 não conhece os três `kind` novos");
    expect(text).toContain("não responde nada para eles");
    expect(text).toContain("é o prazo do próprio backend que encerra o pedido");
  });

  it.each([
    ["KnowledgeAiSuggestAnswerPayload", aiSuggestAnswerPayloadSchema],
    ["KnowledgeAiValidatePayload", aiValidatePayloadSchema],
    ["KnowledgeAiTriagePayload", aiTriagePayloadSchema],
    ["KnowledgeAiSuggestAnswerResult", aiSuggestAnswerResultSchema],
    ["KnowledgeAiValidateResult", aiValidateResultSchema],
    ["KnowledgeAiTriageResult", aiTriageResultSchema],
    ["KnowledgeUsage", knowledgeUsageSchema],
  ] as const)("the example of %s is valid for the YAML and for the code", (name, schema) => {
    const example = looseSchemas[name]?.example as unknown;
    expect(example, `${name} has no example`).toBeDefined();
    const validateExample = componentValidator(name);
    expect(validateExample(example), JSON.stringify(validateExample.errors)).toBe(true);
    expect(schema.safeParse(example).success).toBe(true);
  });

  // The same sample goes through the YAML (Ajv) and through the Zod schema of
  // the code: the two must give the same answer.
  it.each([
    ["a suggestion request", suggest()],
    [
      "a suggestion request at every limit",
      suggest({
        question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
        category: "c".repeat(KNOWLEDGE_CATEGORY_MAX_LENGTH),
        locale: "l".repeat(KNOWLEDGE_LOCALE_MAX_LENGTH),
        instructions: "i".repeat(KNOWLEDGE_INSTRUCTIONS_MAX_LENGTH),
        services: Array.from({ length: KNOWLEDGE_SERVICES_MAX_ITEMS }, () => ({
          ...service,
          name: "n".repeat(KNOWLEDGE_SERVICE_NAME_MAX_LENGTH),
        })),
      }),
    ],
    [
      "a suggestion request with no category, no instructions and no services",
      suggest({
        category: null,
        locale: "l".repeat(KNOWLEDGE_LOCALE_MIN_LENGTH),
        instructions: "",
        services: [],
      }),
    ],
    [
      "a service with no duration and no price",
      withService({ duration_minutes: 0, price_amount: null }),
    ],
    ["a service that is free", withService({ price_amount: 0 })],
    ["a validation request", validate()],
    [
      "a validation request at every limit",
      validate({
        question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
        answer: "a".repeat(KNOWLEDGE_ANSWER_MAX_LENGTH),
        category: "c".repeat(KNOWLEDGE_CATEGORY_MAX_LENGTH),
        keywords: Array.from({ length: KNOWLEDGE_KEYWORDS_MAX_ITEMS }, () =>
          "k".repeat(KNOWLEDGE_KEYWORD_MAX_LENGTH),
        ),
        sensitive: true,
        locale: "l".repeat(KNOWLEDGE_LOCALE_MAX_LENGTH),
      }),
    ],
    [
      "a validation request with no answer, no category and no keywords",
      validate({ answer: null, category: null, keywords: [] }),
    ],
    ["a triage request", triage()],
    [
      "a triage request at every limit",
      triage({
        text: "t".repeat(KNOWLEDGE_TRIAGE_TEXT_MAX_LENGTH),
        locale: "l".repeat(KNOWLEDGE_LOCALE_MAX_LENGTH),
        candidates: itemIds(KNOWLEDGE_TRIAGE_CANDIDATES_MAX_ITEMS).map((item_id) => ({
          item_id,
          question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
        })),
      }),
    ],
    ["a triage request with no candidates", triage({ candidates: [] })],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validateRequest = componentValidator("KnowledgeRequest");
    expect(validateRequest(sample), JSON.stringify(validateRequest.errors)).toBe(true);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["a suggestion request with an empty question", suggest({ question: "" })],
    ["a suggestion request with a question over the limit", suggest({ question: "q".repeat(501) })],
    ["a suggestion request with an empty category", suggest({ category: "" })],
    ["a suggestion request with a category over the limit", suggest({ category: "c".repeat(81) })],
    ["a locale of 1 character", suggest({ locale: "p" })],
    ["a locale over the limit", suggest({ locale: "l".repeat(36) })],
    ["instructions over the limit", suggest({ instructions: "i".repeat(8001) })],
    ["instructions that are null", suggest({ instructions: null })],
    [
      "a suggestion request with no instructions",
      request("ai.suggest_answer", withoutKey(suggestPayload, "instructions")),
    ],
    [
      "a suggestion request with no services",
      request("ai.suggest_answer", withoutKey(suggestPayload, "services")),
    ],
    [
      "a suggestion request with no category",
      request("ai.suggest_answer", withoutKey(suggestPayload, "category")),
    ],
    [
      "a suggestion request with no locale",
      request("ai.suggest_answer", withoutKey(suggestPayload, "locale")),
    ],
    ["51 services", suggest({ services: Array.from({ length: 51 }, () => service) })],
    ["a service with an empty name", withService({ name: "" })],
    ["a service with a name over the limit", withService({ name: "n".repeat(201) })],
    ["a service with a negative duration", withService({ duration_minutes: -1 })],
    ["a service with a duration that is not an integer", withService({ duration_minutes: 1.5 })],
    ["a service with a negative price", withService({ price_amount: -0.01 })],
    ["a service with a price that is a string", withService({ price_amount: "120.50" })],
    ["a service with a currency of 2 characters", withService({ currency: "BR" })],
    ["a service with a currency of 4 characters", withService({ currency: "BRLL" })],
    ["a service with no currency", suggest({ services: [withoutKey(service, "currency")] })],
    ["a service with no price", suggest({ services: [withoutKey(service, "price_amount")] })],
    ["an unknown key in a service", withService({ description: "text" })],
    ["an unknown key in the suggestion payload", suggest({ answer: "text" })],
    ["a validation request with an empty answer", validate({ answer: "" })],
    ["a validation request with an answer over the limit", validate({ answer: "a".repeat(4001) })],
    [
      "a validation request with no answer key",
      request("ai.validate", withoutKey(validatePayload, "answer")),
    ],
    [
      "a validation request with no locale",
      request("ai.validate", withoutKey(validatePayload, "locale")),
    ],
    [
      "a validation request with 21 keywords",
      validate({ keywords: Array.from({ length: 21 }, () => "k") }),
    ],
    [
      "a validation request with a keyword over the limit",
      validate({ keywords: ["k".repeat(61)] }),
    ],
    ["a validation request with sensitive as a string", validate({ sensitive: "no" })],
    ["a validation request with a revision", validate({ revision: 3 })],
    ["a triage request with an empty text", triage({ text: "" })],
    ["a triage request with a text over the limit", triage({ text: "t".repeat(1001) })],
    ["a triage request with no text", request("ai.triage", withoutKey(triagePayload, "text"))],
    [
      "a triage request with no candidates key",
      request("ai.triage", withoutKey(triagePayload, "candidates")),
    ],
    [
      "201 candidates",
      triage({ candidates: itemIds(201).map((item_id) => ({ item_id, question: "q" })) }),
    ],
    ["a candidate with no question", triage({ candidates: [{ item_id: ITEM_ID }] })],
    ["a candidate with no item id", triage({ candidates: [{ question: "q" }] })],
    [
      "a candidate with an empty question",
      triage({ candidates: [{ ...candidate, question: "" }] }),
    ],
    [
      "a candidate with a question over the limit",
      triage({ candidates: [{ ...candidate, question: "q".repeat(501) }] }),
    ],
    ["an unknown key in a candidate", triage({ candidates: [{ ...candidate, answer: "text" }] })],
    ["an unknown key in the triage payload", triage({ contact: "text" })],
    ["a kind outside the list", request("ai.rewrite", suggestPayload)],
    ["an unknown key in a request of a new kind", { ...triage(), priority: 1 }],
  ])("the YAML and the code both refuse %s", (_label, sample) => {
    expect(componentValidator("KnowledgeRequest")(sample)).toBe(false);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(false);
  });

  it("the code refuses a payload of one kind under another kind (prose in the YAML)", () => {
    const payloads: Record<string, unknown> = {
      "index.upsert": { ...validatePayload, revision: 3, locale: undefined },
      "index.delete": { item_id: ITEM_ID, revision: 4 },
      "index.reconcile": { keep: [ITEM_ID] },
      "ai.suggest_answer": suggestPayload,
      "ai.validate": validatePayload,
      "ai.triage": triagePayload,
      "ai.audit_chat": {
        locale: "pt-BR",
        message: "Which items talk about Saturdays?",
        history: [],
        item_ids: [],
      },
      "ai.generate_questions": {
        locale: "pt-BR",
        items: [],
        off_base: { want: 1, existing: [] },
      },
      "ai.evaluate": {
        mode: "full",
        locale: "pt-BR",
        agent_config: {},
        questions: [
          {
            question_id: ITEM_ID,
            text: "Do you sell gift cards?",
            expect: "handoff",
            reference: null,
            item_id: null,
          },
        ],
      },
      "ai.audit": {
        locale: "pt-BR",
        published: [
          { item_id: ITEM_ID, version_id: VERSION_ID },
          { item_id: VERSION_ID, version_id: VERSION_ID },
        ],
        in_review: [],
      },
    };
    expect(Object.keys(payloads)).toEqual([...KNOWLEDGE_REQUEST_KINDS]);
    for (const kind of KNOWLEDGE_REQUEST_KINDS) {
      for (const payloadOf of KNOWLEDGE_REQUEST_KINDS) {
        // JSON on the queue has no `undefined`: drop it as the serializer would.
        const sample = JSON.parse(JSON.stringify(request(kind, payloads[payloadOf]))) as unknown;
        expect(
          knowledgeRequestSchema.safeParse(sample).success,
          `${kind} with the payload of ${payloadOf}`,
        ).toBe(kind === payloadOf);
      }
    }
  });

  it.each([
    ["a suggestion", suggestResult],
    [
      "a suggestion at every limit",
      {
        suggestion: "s".repeat(KNOWLEDGE_ANSWER_MAX_LENGTH),
        missing: Array.from({ length: KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS }, () =>
          "m".repeat(KNOWLEDGE_SUGGEST_MISSING_MAX_LENGTH),
        ),
        used_item_ids: itemIds(KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS),
        compared: 1_000,
      },
    ],
    [
      "a suggestion with nothing missing, drawn from no item",
      { suggestion: "s", missing: [], used_item_ids: [], compared: 0 },
    ],
  ])("the YAML and the code both accept, as a suggestion result, %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeAiSuggestAnswerResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiSuggestAnswerResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["an empty suggestion", { ...suggestResult, suggestion: "" }],
    ["a suggestion over the limit", { ...suggestResult, suggestion: "s".repeat(4001) }],
    ["6 missing entries", { ...suggestResult, missing: Array.from({ length: 6 }, () => "m") }],
    ["an empty missing entry", { ...suggestResult, missing: [""] }],
    ["a missing entry over the limit", { ...suggestResult, missing: ["m".repeat(201)] }],
    ["6 used items", { ...suggestResult, used_item_ids: itemIds(6) }],
    ["a used item that is not a string", { ...suggestResult, used_item_ids: [7] }],
    ["a negative compared", { ...suggestResult, compared: -1 }],
    ["a compared that is not an integer", { ...suggestResult, compared: 1.5 }],
    ["no suggestion", withoutKey(suggestResult, "suggestion")],
    ["no missing", withoutKey(suggestResult, "missing")],
    ["no used_item_ids", withoutKey(suggestResult, "used_item_ids")],
    ["no compared", withoutKey(suggestResult, "compared")],
  ])("the YAML and the code both refuse, as a suggestion result, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeAiSuggestAnswerResult")(sample)).toBe(false);
    expect(aiSuggestAnswerResultSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    ["consistent with an empty list", consistentResult],
    ["consistent with nothing compared", { ...consistentResult, compared: 0 }],
    ["findings with one entry", findingsResult],
    [
      "findings at every limit",
      {
        verdict: "findings",
        compared: KNOWLEDGE_VALIDATE_COMPARED_MAX,
        findings: itemIds(KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS).map((item_id, i) => ({
          type: KNOWLEDGE_VALIDATE_FINDING_TYPES[i % KNOWLEDGE_VALIDATE_FINDING_TYPES.length],
          item_id,
          explanation: "e".repeat(KNOWLEDGE_VALIDATE_EXPLANATION_MAX_LENGTH),
        })),
      },
    ],
  ])("the YAML and the code both accept, as a validation result, %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeAiValidateResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiValidateResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    // The two impossible combinations.
    ["consistent with a finding", { ...consistentResult, findings: [finding] }],
    ["findings with an empty list", { ...findingsResult, findings: [] }],
    ["a verdict outside the list", { ...consistentResult, verdict: "ok" }],
    ["a compared over the limit", { ...consistentResult, compared: 21 }],
    ["a negative compared", { ...consistentResult, compared: -1 }],
    ["a compared that is not an integer", { ...consistentResult, compared: 2.5 }],
    [
      "21 findings",
      { ...findingsResult, findings: itemIds(21).map((item_id) => ({ ...finding, item_id })) },
    ],
    [
      "a finding type outside the list",
      { ...findingsResult, findings: [{ ...finding, type: "typo" }] },
    ],
    [
      "a finding with an empty explanation",
      { ...findingsResult, findings: [{ ...finding, explanation: "" }] },
    ],
    [
      "a finding with an explanation over the limit",
      { ...findingsResult, findings: [{ ...finding, explanation: "e".repeat(501) }] },
    ],
    [
      "a finding with no item id",
      { ...findingsResult, findings: [withoutKey(finding, "item_id")] },
    ],
    [
      "a finding with no explanation",
      { ...findingsResult, findings: [withoutKey(finding, "explanation")] },
    ],
    ["no verdict", withoutKey(consistentResult, "verdict")],
    ["no compared", withoutKey(consistentResult, "compared")],
    ["no findings", withoutKey(consistentResult, "findings")],
  ])("the YAML and the code both refuse, as a validation result, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeAiValidateResult")(sample)).toBe(false);
    expect(aiValidateResultSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    ["a match", matchResult],
    ["a new candidate", newResult],
    ["a new candidate with no category", { ...newResult, category: null }],
    [
      "a new candidate at every limit",
      {
        outcome: "new",
        question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
        category: "c".repeat(KNOWLEDGE_CATEGORY_MAX_LENGTH),
      },
    ],
    ...["not_a_question", "personal_data", "unclear"].map(
      (reason) => [`a discard for ${reason}`, { outcome: "discard", reason }] as [string, object],
    ),
  ])("the YAML and the code both accept, as a triage result, %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeAiTriageResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiTriageResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["an outcome outside the list", { outcome: "merge", item_id: ITEM_ID }],
    ["no outcome", { item_id: ITEM_ID }],
    ["a match with no item id", { outcome: "match" }],
    ["a match that carries only a question", { outcome: "match", question: "q", category: null }],
    ["a new candidate with no question", withoutKey(newResult, "question")],
    ["a new candidate with no category key", withoutKey(newResult, "category")],
    ["a new candidate with an empty question", { ...newResult, question: "" }],
    ["a new candidate with a question over the limit", { ...newResult, question: "q".repeat(501) }],
    ["a new candidate with an empty category", { ...newResult, category: "" }],
    ["a new candidate with a category over the limit", { ...newResult, category: "c".repeat(81) }],
    ["a discard with no reason", { outcome: "discard" }],
    ["a discard with a reason outside the list", { outcome: "discard", reason: "spam" }],
    ["a result that is not an object", "match"],
  ])("the YAML and the code both refuse, as a triage result, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeAiTriageResult")(sample)).toBe(false);
    expect(aiTriageResultSchema.safeParse(sample).success).toBe(false);
  });

  it("the code builds only the keys of the kind; the YAML leaves each result open (prose in the YAML)", () => {
    const samples = [
      [
        "KnowledgeAiSuggestAnswerResult",
        aiSuggestAnswerResultSchema,
        { ...suggestResult, took_ms: 12 },
      ],
      ["KnowledgeAiValidateResult", aiValidateResultSchema, { ...consistentResult, took_ms: 12 }],
      ["KnowledgeAiTriageResult", aiTriageResultSchema, { ...matchResult, took_ms: 12 }],
      ["KnowledgeAiTriageResult", aiTriageResultSchema, { ...discardResult, took_ms: 12 }],
    ] as const;
    for (const [name, schema, sample] of samples) {
      const validateResult = componentValidator(name);
      expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
      expect(schema.safeParse(sample).success, name).toBe(false);
    }
  });

  it.each([
    ["a usage", usage],
    [
      "a usage with no cost: the model is not in the price table",
      { ...usage, cost_usd_micros: null },
    ],
    ["a usage of zero", { input_tokens: 0, output_tokens: 0, cost_usd_micros: 0, model: "m" }],
    [
      "a model name at the limit",
      { ...usage, model: "m".repeat(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH) },
    ],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validateUsage = componentValidator("KnowledgeUsage");
    expect(validateUsage(sample), JSON.stringify(validateUsage.errors)).toBe(true);
    expect(knowledgeUsageSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["negative input tokens", { ...usage, input_tokens: -1 }],
    ["input tokens that are not an integer", { ...usage, input_tokens: 1.5 }],
    ["negative output tokens", { ...usage, output_tokens: -1 }],
    ["output tokens that are a string", { ...usage, output_tokens: "85" }],
    ["a negative cost", { ...usage, cost_usd_micros: -1 }],
    ["a cost that is not an integer", { ...usage, cost_usd_micros: 0.5 }],
    ["an empty model name", { ...usage, model: "" }],
    ["a model name over the limit", { ...usage, model: "m".repeat(121) }],
    ["an unknown key", { ...usage, total_tokens: 1285 }],
    ["no input tokens", withoutKey(usage, "input_tokens")],
    ["no output tokens", withoutKey(usage, "output_tokens")],
    ["no cost key", withoutKey(usage, "cost_usd_micros")],
    ["no model", withoutKey(usage, "model")],
  ])("the YAML and the code both refuse, as a usage, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeUsage")(sample)).toBe(false);
    expect(knowledgeUsageSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    [
      "a done suggestion with usage",
      envelope("ai.suggest_answer", { status: "done", result: suggestResult, usage }),
    ],
    [
      "a done validation with usage",
      envelope("ai.validate", { status: "done", result: findingsResult, usage }),
    ],
    [
      "a done triage with usage",
      envelope("ai.triage", { status: "done", result: newResult, usage }),
    ],
    [
      "a done result of a new kind with no usage",
      envelope("ai.triage", { status: "done", result: matchResult }),
    ],
    [
      "a failed result with usage: the model was called and answered out of the format",
      envelope("ai.validate", {
        status: "failed",
        error: { code: "llm_invalid_output", message: KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output },
        usage: { ...usage, cost_usd_micros: null },
      }),
    ],
    [
      "a failed result with no usage: the model could not be called",
      envelope("ai.suggest_answer", {
        status: "failed",
        error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
      }),
    ],
    [
      "a result of 1.3.0, with no usage",
      envelope("index.reconcile", { status: "done", result: { deleted: 3 } }),
    ],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(knowledgeResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    [
      "a usage that is null",
      envelope("ai.triage", { status: "done", result: matchResult, usage: null }),
    ],
    [
      "a usage with no model",
      envelope("ai.triage", {
        status: "done",
        result: matchResult,
        usage: withoutKey(usage, "model"),
      }),
    ],
    [
      "a usage with an unknown key",
      envelope("ai.triage", {
        status: "done",
        result: matchResult,
        usage: { ...usage, cached: 1 },
      }),
    ],
    [
      "a usage with negative tokens on a failed result",
      envelope("ai.triage", {
        status: "failed",
        error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
        usage: { ...usage, output_tokens: -1 },
      }),
    ],
    [
      "an error code that is not in the list",
      envelope("ai.triage", {
        status: "failed",
        error: { code: "llm_timeout", message: "It did not work." },
      }),
    ],
    ["a kind outside the list", envelope("ai.rewrite", { status: "done", result: matchResult })],
  ])("the YAML and the code both refuse, as a result message, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeResult")(sample)).toBe(false);
    expect(knowledgeResultSchema.safeParse(sample).success).toBe(false);
  });
});

describe("contract: test questions and evaluation rounds (the batch queue, 1.5.0)", () => {
  // Made-up ids: the right shape for a UUID and nothing else.
  const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
  const ORGANIZATION_ID = "22222222-2222-4222-8222-222222222222";
  const ITEM_ID = "33333333-3333-4333-8333-333333333333";
  const VERSION_ID = "44444444-4444-4444-8444-444444444444";
  const QUESTION_ID = "66666666-6666-4666-8666-666666666666";

  const ids = (count: number): string[] =>
    Array.from(
      { length: count },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
  const withoutKey = (source: Record<string, unknown>, key: string) => {
    const copy = { ...source };
    delete copy[key];
    return copy;
  };

  const UUID = { type: "string", format: "uuid" };
  const COUNT = { type: "integer", minimum: 0 };
  const QUESTION = { type: "string", minLength: 1, maxLength: KNOWLEDGE_QUESTION_MAX_LENGTH };
  const LOCALE = {
    type: "string",
    minLength: KNOWLEDGE_LOCALE_MIN_LENGTH,
    maxLength: KNOWLEDGE_LOCALE_MAX_LENGTH,
  };
  const MODEL = { minLength: 1, maxLength: KNOWLEDGE_USAGE_MODEL_MAX_LENGTH };
  const AGENT_CONFIG_REF = { $ref: "#/components/schemas/AgentConfig" };
  const oneLine = (text: unknown): string => (text as string).replace(/\s+/g, " ");
  /** The general description as one line of text. */
  const generalText = (): string => oneLine(spec.info.description);
  /** The properties of a schema, or of one branch of a schema. */
  const propertiesOf = (schema: Loose | undefined): Loose => (schema?.properties ?? {}) as Loose;
  /** The two shapes of an evaluation payload, in the order of the modes. */
  const roundShapes = (): Loose[] =>
    (looseSchemas["KnowledgeAiEvaluatePayload"]?.oneOf ?? []) as Loose[];
  /** One entry of the results of an evaluation round. */
  const entrySchema = (): Loose =>
    looseSchemas["KnowledgeAiEvaluateResult"]?.properties?.results?.items as Loose;

  // Invented content: no organization, item or person is real.
  const generateItem = {
    item_id: ITEM_ID,
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm.",
    sensitive: false,
    want: 3,
    existing: ["When do you open?"],
  };
  const offBase = { want: 2, existing: ["Do you sell gift cards?"] };
  const generatePayload = { locale: "pt-BR", items: [generateItem], off_base: offBase };
  const question = {
    question_id: QUESTION_ID,
    text: "When do you open?",
    expect: "answer",
    reference: "Monday to Friday, from 9 am to 6 pm.",
    item_id: ITEM_ID,
  };
  const handoffQuestion = { ...question, expect: "handoff", reference: null, item_id: null };
  const change = {
    item_id: ITEM_ID,
    version_id: VERSION_ID,
    question: "What are the opening hours?",
    answer: "Monday to Saturday, from 9 am to 6 pm.",
    keywords: ["hours", "opening"],
    category: "General",
    sensitive: false,
  };
  const agentConfig = {
    system_prompt: "You are the assistant of a made-up clinic.",
    default_model: "openai/gpt-4o-mini",
  };
  const profiles = {
    agents: {
      attendant: {
        system_prompt: "You answer questions about a made-up clinic.",
        tools: ["search-faq", "request-human"],
        knowledge: { mode: "auto", on_no_match: "handoff" },
      },
    },
    routing: { default: "attendant", complaint: "human" },
  };
  const fullPayload = {
    mode: "full",
    locale: "pt-BR",
    agent_config: agentConfig,
    questions: [question],
  };
  const reviewPayload = { ...fullPayload, mode: "review", changes: [change] };

  const request = (kind: string, payload: unknown) => ({
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind,
    payload,
  });
  const generate = (over: Record<string, unknown> = {}) =>
    request("ai.generate_questions", { ...generatePayload, ...over });
  const withItem = (over: Record<string, unknown>) =>
    generate({ items: [{ ...generateItem, ...over }] });
  const withOffBase = (over: Record<string, unknown>) =>
    generate({ off_base: { ...offBase, ...over } });
  /** `count` items of distinct ids, each asking for `want` questions. */
  const itemsWanting = (count: number, want: number, over: Record<string, unknown> = {}) =>
    ids(count).map((item_id) => ({ ...generateItem, item_id, want, existing: [], ...over }));
  const full = (over: Record<string, unknown> = {}) =>
    request("ai.evaluate", { ...fullPayload, ...over });
  const review = (over: Record<string, unknown> = {}) =>
    request("ai.evaluate", { ...reviewPayload, ...over });
  const withQuestion = (over: Record<string, unknown>) =>
    full({ questions: [{ ...question, ...over }] });
  const withChange = (over: Record<string, unknown>) =>
    review({ changes: [{ ...change, ...over }] });
  const withConfig = (agent_config: unknown) => full({ agent_config });

  const generateResult = {
    questions: [
      { text: "On which days do you open?", item_id: ITEM_ID },
      { text: "Do you sell gift cards?", item_id: null },
    ],
    dropped: 1,
  };
  const answered = {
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
  const handoff = {
    ...answered,
    outcome: "handoff",
    handoff_cause: "no_match",
    passed: false,
    judged: false,
    reason: null,
    answer: null,
    retrieved_item_ids: [] as string[],
    reference_retrieved: false,
    best_score: null,
  };
  const skipped = {
    ...handoff,
    evaluated: false,
    outcome: null,
    handoff_cause: null,
    passed: null,
    retrieved_item_ids: [ITEM_ID],
    reference_retrieved: null,
    best_score: 0.4,
  };
  const evaluateResult = {
    profile: "attendant",
    answer_model: "openai/gpt-4o-mini",
    judge_model: "openai/gpt-4o",
    results: [answered],
  };
  const withEntry = (over: Record<string, unknown>, base: Record<string, unknown> = answered) => ({
    ...evaluateResult,
    results: [{ ...base, ...over }],
  });

  const usage = {
    input_tokens: 48_000,
    output_tokens: 6_200,
    cost_usd_micros: 10_920,
    model: "openai/gpt-4o-mini",
  };
  const envelope = (kind: string, rest: Record<string, unknown>) => ({
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind,
    ...rest,
  });

  it("the kinds of the batch queue are the last ones that call a model, in the code and in the YAML", () => {
    // The two of 1.5.0, then the audit report (1.6.0).
    expect([...KNOWLEDGE_BATCH_KINDS]).toEqual([
      "ai.generate_questions",
      "ai.evaluate",
      "ai.audit",
    ]);
    expect(KNOWLEDGE_AI_KINDS.slice(-KNOWLEDGE_BATCH_KINDS.length)).toEqual([
      ...KNOWLEDGE_BATCH_KINDS,
    ]);
    // A request and its result name the kind with the same list.
    const kind = looseSchemas["KnowledgeRequest"]?.properties?.kind as Loose;
    expect(kind.enum).toEqual([...KNOWLEDGE_REQUEST_KINDS]);
    expect(looseSchemas["KnowledgeResult"]?.properties?.kind?.enum).toEqual([
      ...KNOWLEDGE_REQUEST_KINDS,
    ]);
    // The description presents the two of 1.5.0 under the batch queue.
    const text = oneLine(kind.description);
    const batch = text.slice(text.indexOf("fila de lotes (1.5.0)"));
    for (const batchKind of ["ai.generate_questions", "ai.evaluate"]) {
      expect(batch, batchKind).toContain(`- \`${batchKind}\` —`);
    }
  });

  it("the payload schemas exist and are closed objects, down to what they carry", () => {
    for (const name of ["KnowledgeAiGenerateQuestionsPayload", "KnowledgeAiEvaluateQuestion"]) {
      const schema = looseSchemas[name];
      expect(schema, `spec has no schema ${name}`).toBeDefined();
      expect(schema?.type, name).toBe("object");
      expect(schema?.additionalProperties, name).toBe(false);
    }
    const generation = propertiesOf(looseSchemas["KnowledgeAiGenerateQuestionsPayload"]);
    const nested: [string, Loose][] = [
      ["an item of a generation", generation.items?.items as Loose],
      ["off_base", generation.off_base as Loose],
      ["a change", propertiesOf(roundShapes()[1]).changes?.items as Loose],
    ];
    for (const [label, schema] of nested) {
      expect(schema?.type, label).toBe("object");
      expect(schema?.additionalProperties, label).toBe(false);
    }
  });

  it("an evaluation payload has one closed shape for each mode", () => {
    const schema = looseSchemas["KnowledgeAiEvaluatePayload"];
    expect(schema, "spec has no schema KnowledgeAiEvaluatePayload").toBeDefined();
    const shapes = roundShapes();
    expect(shapes.map((shape) => shape.properties?.mode?.const as unknown)).toEqual([
      ...KNOWLEDGE_EVALUATE_MODES,
    ]);
    expect([...KNOWLEDGE_EVALUATE_MODES]).toEqual(["full", "review"]);
    for (const shape of shapes) {
      expect(shape.type).toBe("object");
      expect(shape.additionalProperties).toBe(false);
    }

    // Each shape requires exactly the keys of the member of the code with its mode.
    const members = aiEvaluatePayloadSchema.options;
    expect(members).toHaveLength(shapes.length);
    shapes.forEach((shape, i) => {
      const keys = Object.keys(members[i]!.shape);
      expect(shape.required, String(shape.properties?.mode?.const)).toEqual(keys);
      expect(Object.keys(propertiesOf(shape))).toEqual(keys);
    });
    const [fullShape, reviewShape] = shapes.map((shape) => propertiesOf(shape));
    expect(Object.keys(fullShape!)).toEqual(["mode", "locale", "agent_config", "questions"]);
    // Only a review round carries changes.
    expect(Object.keys(reviewShape!)).toEqual([...Object.keys(fullShape!), "changes"]);

    const text = oneLine(schema?.description);
    expect(text).toContain("- `full` —");
    expect(text).toContain("Não aceita `changes`");
    expect(text).toContain("- `review` —");
    expect(text).toContain("só em memória");
    expect(text).toContain("Exige `changes`");
  });

  it("the two result schemas exist and are open objects, as the result of the envelope is", () => {
    for (const name of ["KnowledgeAiGenerateQuestionsResult", "KnowledgeAiEvaluateResult"]) {
      const schema = looseSchemas[name];
      expect(schema, `spec has no schema ${name}`).toBeDefined();
      expect(schema?.type, name).toBe("object");
      expect(schema?.additionalProperties, name).toBe(true);
      expect(oneLine(schema?.description), name).toContain("O objeto é aberto");
    }
    // What a result lists is open too: nothing in it forbids a new key.
    const generated = looseSchemas["KnowledgeAiGenerateQuestionsResult"]?.properties?.questions
      ?.items as Loose;
    expect(generated.type).toBe("object");
    expect(generated.additionalProperties).toBeUndefined();
    expect(entrySchema().type).toBe("object");
    expect(entrySchema().additionalProperties).toBeUndefined();
  });

  it("KnowledgeRequest.payload and KnowledgeResult.result pair each kind with its schema", () => {
    const payload = oneLine(looseSchemas["KnowledgeRequest"]?.properties?.payload?.description);
    expect(payload).toContain("`ai.generate_questions` leva `KnowledgeAiGenerateQuestionsPayload`");
    expect(payload).toContain("`ai.evaluate` leva `KnowledgeAiEvaluatePayload`");
    const result = oneLine(looseSchemas["KnowledgeResult"]?.properties?.result?.description);
    expect(result).toContain("`ai.generate_questions` leva `KnowledgeAiGenerateQuestionsResult`");
    expect(result).toContain("`ai.evaluate` leva `KnowledgeAiEvaluateResult`");
  });

  it("KnowledgeAiGenerateQuestionsPayload requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiGenerateQuestionsPayload"];
    expect(schema?.required).toEqual(Object.keys(aiGenerateQuestionsPayloadSchema.shape));
    expect(schema?.required).toEqual(["locale", "items", "off_base"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.locale).toMatchObject(LOCALE);
    expect(p.items).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS,
    });
    // The list may be empty: the rule that ties it to off_base is an anyOf.
    expect(p.items.minItems).toBeUndefined();

    const item = p.items.items as Loose;
    expect(item.required).toEqual(Object.keys(aiGenerateQuestionsItemSchema.shape));
    expect(item.required).toEqual([
      "item_id",
      "question",
      "answer",
      "sensitive",
      "want",
      "existing",
    ]);
    const i = propertiesOf(item);
    expect(Object.keys(i)).toEqual(item.required);
    expect(i.item_id).toMatchObject(UUID);
    expect(i.question).toMatchObject(QUESTION);
    expect(i.answer).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH,
    });
    expect(oneLine(i.answer.description)).toContain("O backend corta a resposta nesse tamanho");
    expect(i.sensitive.type).toBe("boolean");
    expect(i.want).toMatchObject({
      type: "integer",
      minimum: KNOWLEDGE_GENERATE_ITEM_WANT_MIN,
      maximum: KNOWLEDGE_GENERATE_ITEM_WANT_MAX,
    });
    expect(i.existing).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS,
    });
    expect(i.existing.minItems).toBeUndefined();
    expect(i.existing.items).toMatchObject(QUESTION);

    const off = p.off_base as Loose;
    expect(off.required).toEqual(Object.keys(aiGenerateQuestionsOffBaseSchema.shape));
    expect(off.required).toEqual(["want", "existing"]);
    const o = propertiesOf(off);
    expect(Object.keys(o)).toEqual(off.required);
    expect(o.want).toMatchObject({ ...COUNT, maximum: KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX });
    expect(o.existing).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS,
    });
    expect(o.existing.minItems).toBeUndefined();
    expect(o.existing.items).toMatchObject(QUESTION);
  });

  it("KnowledgeAiGenerateQuestionsPayload refuses a request that asks for nothing, and gives the sum in words", () => {
    const schema = looseSchemas["KnowledgeAiGenerateQuestionsPayload"];
    // One item at least, or one question outside the base at least.
    expect(schema?.anyOf).toEqual([
      { properties: { items: { minItems: 1 } } },
      { properties: { off_base: { properties: { want: { minimum: 1 } } } } },
    ]);
    const text = oneLine(schema?.description);
    expect(text).toContain("Um pedido que não pede nenhuma pergunta é inválido");
    expect(text).toContain("`items` só pode vir vazia quando `off_base.want` é 1 ou mais");
    expect(text).toContain(
      `A soma de todos os \`want\` (os dos itens e o de \`off_base\`) é no máximo ${KNOWLEDGE_GENERATE_WANT_TOTAL_MAX}`,
    );
  });

  it("an evaluation payload carries the locale, the agent_config of a dispatch and the questions", () => {
    const dispatch = propertiesOf(looseSchemas["DispatchPayload"]);
    for (const shape of roundShapes()) {
      const p = propertiesOf(shape);
      expect(p.mode.type).toBe("string");
      expect(p.locale).toMatchObject(LOCALE);
      // The component a dispatch uses, and nothing next to the reference.
      expect(p.agent_config).toEqual(AGENT_CONFIG_REF);
      expect(p.agent_config).toEqual(dispatch.agent_config);
      expect(p.questions).toMatchObject({
        type: "array",
        minItems: 1,
        maxItems: KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS,
      });
      expect(p.questions.items).toEqual({
        $ref: "#/components/schemas/KnowledgeAiEvaluateQuestion",
      });
    }
    const text = oneLine(looseSchemas["KnowledgeAiEvaluatePayload"]?.description);
    expect(text).toContain("`agent_config` é o objeto que um despacho de execução leva");
    expect(text).toContain("aqui é obrigatório");
    expect(text).toContain(
      "Um conjunto de perfis que um despacho recusaria torna o pedido inválido",
    );
  });

  it("the agent_config of a round is the schema of a dispatch, not a second definition", () => {
    // In a dispatch the key is optional; what it holds is the same schema.
    expect(executionPayloadSchema.shape.agent_config.unwrap()).toBe(agentConfigSchema);
    for (const member of aiEvaluatePayloadSchema.options) {
      expect(member.shape.agent_config).toBe(agentConfigSchema);
    }

    const dispatch = (agent_config: unknown) => () =>
      parseExecutionPayload({ ...backendDispatchPayload(), agent_config });
    const round = (agent_config: unknown): boolean =>
      knowledgeRequestSchema.safeParse(withConfig(agent_config)).success;

    // What a dispatch accepts, a round accepts: an open object, with or without profiles.
    for (const accepted of [
      agentConfig,
      {},
      { ...agentConfig, max_context_tokens: 4000 },
      { ...agentConfig, ...profiles },
    ]) {
      expect(dispatch(accepted)).not.toThrow();
      expect(round(accepted)).toBe(true);
    }
    // What a dispatch refuses, a round refuses.
    for (const refused of [
      { ...agentConfig, default_model: "acme/model-1" },
      { ...agentConfig, agents: profiles.agents },
      { ...agentConfig, ...profiles, routing: { default: "seller" } },
    ]) {
      expect(dispatch(refused)).toThrow();
      expect(round(refused)).toBe(false);
    }
    // In a round the key itself is required.
    expect(dispatch(undefined)).not.toThrow();
    expect(
      knowledgeRequestSchema.safeParse(
        request("ai.evaluate", withoutKey(fullPayload, "agent_config")),
      ).success,
    ).toBe(false);
  });

  it("KnowledgeAiEvaluateQuestion requires every field, with the vocabulary and the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiEvaluateQuestion"];
    expect(schema?.required).toEqual(Object.keys(aiEvaluateQuestionSchema.shape));
    expect(schema?.required).toEqual(["question_id", "text", "expect", "reference", "item_id"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.question_id).toMatchObject(UUID);
    // A test question is a question: it has the limit of one.
    expect(p.text).toMatchObject(QUESTION);
    expect(p.expect.enum).toEqual([...KNOWLEDGE_EVALUATE_EXPECTATIONS]);
    expect([...KNOWLEDGE_EVALUATE_EXPECTATIONS]).toEqual(["answer", "handoff"]);
    expect(p.reference.type).toEqual(["string", "null"]);
    expect(p.reference).toMatchObject({
      minLength: 1,
      maxLength: KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH,
    });
    // A reference is an answer: it has the limit of one.
    expect(KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH).toBe(KNOWLEDGE_ANSWER_MAX_LENGTH);
    expect(p.item_id.type).toEqual(["string", "null"]);
    expect(p.item_id.format).toBe("uuid");
  });

  it("KnowledgeAiEvaluateQuestion ties the reference to the expectation: a text with answer, null with handoff", () => {
    const schema = looseSchemas["KnowledgeAiEvaluateQuestion"];
    expect(schema?.oneOf).toEqual([
      { properties: { expect: { const: "answer" }, reference: { type: "string" } } },
      { properties: { expect: { const: "handoff" }, reference: { type: "null" } } },
    ]);
    const text = oneLine(schema?.description);
    expect(text).toContain("Com `expect` `answer` a pergunta leva uma `reference`");
    expect(text).toContain("com `expect` `handoff`, `reference` é `null`");
    expect(text).toContain("As outras duas combinações são inválidas");
  });

  it("a change of a review round is the content of an upsert without its revision, with the same limits", () => {
    const changes = propertiesOf(roundShapes()[1]).changes as Loose;
    expect(changes).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS,
    });
    const item = changes.items as Loose;
    expect(item.required).toEqual(Object.keys(aiEvaluateChangeSchema.shape));
    expect(item.required).toEqual([
      "item_id",
      "version_id",
      "question",
      "answer",
      "keywords",
      "category",
      "sensitive",
    ]);
    const p = propertiesOf(item);
    expect(Object.keys(p)).toEqual(item.required);

    const upsert = looseSchemas["KnowledgeIndexUpsertPayload"];
    expect(item.required).toEqual(
      (upsert?.required as string[]).filter((key) => key !== "revision"),
    );
    // The same type and the same limits, key by key; the words are its own.
    const constraints = (schema: Loose): Loose => {
      const { description: _description, example: _example, ...rest } = schema;
      return rest;
    };
    for (const key of item.required as string[]) {
      expect(constraints(p[key] as Loose), key).toEqual(
        constraints(propertiesOf(upsert)[key] as Loose),
      );
    }
    expect(p.answer).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_ANSWER_MAX_LENGTH,
    });
    expect(p.keywords).toMatchObject({ type: "array", maxItems: KNOWLEDGE_KEYWORDS_MAX_ITEMS });
    expect(p.category.type).toEqual(["string", "null"]);
    expect(p.category.maxLength).toBe(KNOWLEDGE_CATEGORY_MAX_LENGTH);
  });

  it("the description of an evaluation payload says no id comes twice", () => {
    const text = oneLine(looseSchemas["KnowledgeAiEvaluatePayload"]?.description);
    expect(text).toContain("Nenhum `question_id` aparece duas vezes em `questions`");
    expect(text).toContain("nenhum `item_id` aparece duas vezes em `changes`");
    expect(text).toContain("um pedido com um id repetido é inválido");
  });

  it("KnowledgeAiGenerateQuestionsResult requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiGenerateQuestionsResult"];
    expect(schema?.required).toEqual(Object.keys(aiGenerateQuestionsResultSchema.shape));
    expect(schema?.required).toEqual(["questions", "dropped"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.questions).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS,
    });
    expect(p.questions.minItems).toBeUndefined();
    // Everything a request can ask for fits the result.
    expect(KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS).toBe(KNOWLEDGE_GENERATE_WANT_TOTAL_MAX);
    const item = p.questions.items as Loose;
    expect(item.required).toEqual(Object.keys(aiGeneratedQuestionSchema.shape));
    expect(item.required).toEqual(["text", "item_id"]);
    expect(Object.keys(propertiesOf(item))).toEqual(item.required);
    expect(item.properties.text).toMatchObject(QUESTION);
    expect(item.properties.item_id.type).toEqual(["string", "null"]);
    expect(item.properties.item_id.format).toBe("uuid");
    expect(oneLine(item.properties.item_id.description)).toContain(
      "`null` numa pergunta que a base não responde",
    );
    expect(p.dropped).toMatchObject(COUNT);
    expect(p.dropped.maximum).toBeUndefined();
  });

  it("KnowledgeAiEvaluateResult requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiEvaluateResult"];
    expect(schema?.required).toEqual(Object.keys(aiEvaluateResultSchema.shape));
    expect(schema?.required).toEqual(["profile", "answer_model", "judge_model", "results"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.profile.type).toEqual(["string", "null"]);
    expect(p.profile).toMatchObject({
      minLength: 1,
      maxLength: KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH,
    });
    expect(p.answer_model).toMatchObject({ type: "string", ...MODEL });
    expect(p.judge_model.type).toEqual(["string", "null"]);
    expect(p.judge_model).toMatchObject(MODEL);
    // The same cap as the model of the usage.
    expect(propertiesOf(looseSchemas["KnowledgeUsage"]).model.maxLength).toBe(MODEL.maxLength);
    expect(p.results).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS,
    });
    // One entry for each question of the round.
    expect(KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS).toBe(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS);
  });

  it("the name of a profile fits: the cap is the one of a key of AgentConfig.agents", () => {
    // `^[a-z][a-z0-9-]{0,39}$`: one letter and up to 39 more characters.
    const text = oneLine(propertiesOf(looseSchemas["AgentConfig"]).agents.description);
    expect(text).toContain("`^[a-z][a-z0-9-]{0,39}$`");
    expect(KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH).toBe(1 + 39);
  });

  it("an entry of KnowledgeAiEvaluateResult requires every field, with the vocabularies and the limits of the code", () => {
    const entry = entrySchema();
    expect(entry.required).toEqual(Object.keys(aiEvaluateResultEntrySchema.shape));
    expect(entry.required).toEqual([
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
    const p = propertiesOf(entry);
    expect(Object.keys(p)).toEqual(entry.required);
    expect(p.question_id).toMatchObject(UUID);
    expect(p.evaluated.type).toBe("boolean");
    expect(p.outcome.type).toEqual(["string", "null"]);
    expect(p.outcome.enum).toEqual([...KNOWLEDGE_EVALUATE_OUTCOMES, null]);
    expect([...KNOWLEDGE_EVALUATE_OUTCOMES]).toEqual(["answered", "handoff"]);
    expect(p.handoff_cause.type).toEqual(["string", "null"]);
    expect(p.handoff_cause.enum).toEqual([...KNOWLEDGE_EVALUATE_HANDOFF_CAUSES, null]);
    expect([...KNOWLEDGE_EVALUATE_HANDOFF_CAUSES]).toEqual(["no_match", "sensitive"]);
    expect(p.passed.type).toEqual(["boolean", "null"]);
    expect(p.judged.type).toBe("boolean");
    expect(p.reason.type).toEqual(["string", "null"]);
    expect(p.reason).toMatchObject({
      minLength: 1,
      maxLength: KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH,
    });
    expect(p.answer.type).toEqual(["string", "null"]);
    expect(p.answer).toMatchObject({
      minLength: 1,
      maxLength: KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH,
    });
    expect(p.retrieved_item_ids).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS,
    });
    expect(p.retrieved_item_ids.minItems).toBeUndefined();
    expect(p.retrieved_item_ids.items).toMatchObject(UUID);
    expect(p.reference_retrieved.type).toEqual(["boolean", "null"]);
    expect(p.best_score.type).toEqual(["number", "null"]);
    expect(p.best_score).toMatchObject({ minimum: 0, maximum: KNOWLEDGE_EVALUATE_SCORE_MAX });
  });

  it("the YAML gives the rules of an entry in words", () => {
    const text = oneLine(entrySchema().description);
    expect(text).toContain(
      "com `evaluated: false`, `outcome`, `handoff_cause`, `passed`, `reason`, `answer` e `reference_retrieved` são `null` e `judged` é `false`",
    );
    expect(text).toContain(
      "`retrieved_item_ids` e `best_score` ainda podem dizer o que a busca achou",
    );
    expect(text).toContain("com `evaluated: true`, `outcome` e `passed` não são `null`");
    expect(text).toContain("`handoff_cause` não é `null` exatamente quando `outcome` é `handoff`");
    expect(text).toContain("`judged: true` exige `outcome` `answered`, um `reason` e um `answer`");
    expect(text).toContain("`judged: false` exige `reason` `null`");
    // Not evaluated: only in a review round.
    expect(oneLine(propertiesOf(entrySchema()).evaluated.description)).toContain(
      "`false` só numa rodada `review`",
    );
  });

  it("usage keeps one model: for a round it is the one that answered, and tokens and cost add up every call", () => {
    const usageText = oneLine(looseSchemas["KnowledgeUsage"]?.description);
    expect(usageText).toContain("Num `ai.evaluate` (1.5.0), `model` é o modelo que respondeu");
    expect(usageText).toContain("os tokens e o custo somam todas as chamadas do pedido");
    const resultText = oneLine(looseSchemas["KnowledgeAiEvaluateResult"]?.description);
    expect(resultText).toContain("leva um só `model`, o de `answer_model`");
    expect(resultText).toContain("os tokens e o custo somam todas as chamadas do pedido");
    // The shape of the usage did not change.
    expect(looseSchemas["KnowledgeUsage"]?.required).toEqual(
      Object.keys(knowledgeUsageSchema.shape),
    );
    const general = generalText();
    expect(general).toContain("O `usage` continua com um só `model`");
    expect(general).toContain("os tokens e o custo somam todas as chamadas do pedido");
  });

  it("no error code came with the two kinds", () => {
    expect([...KNOWLEDGE_RESULT_ERROR_CODES]).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "llm_failed",
      "llm_invalid_output",
    ]);
    const error = looseSchemas["KnowledgeResult"]?.properties?.error as Loose;
    expect(error.properties.code.enum).toEqual([...KNOWLEDGE_RESULT_ERROR_CODES]);
    expect(generalText()).toContain("Nenhum código de `error` é novo");
  });

  it("the general description presents the two tasks and pairs each with its two schemas", () => {
    const text = generalText();
    expect(spec.info.description).toContain("### Perguntas de teste e rodadas de avaliação");
    for (const [kind, payload, result] of [
      [
        "ai.generate_questions",
        "KnowledgeAiGenerateQuestionsPayload",
        "KnowledgeAiGenerateQuestionsResult",
      ],
      ["ai.evaluate", "KnowledgeAiEvaluatePayload", "KnowledgeAiEvaluateResult"],
    ]) {
      const start = text.indexOf(`- \`${kind}\` —`);
      expect(start, kind).toBeGreaterThanOrEqual(0);
      const line = text.slice(start, text.indexOf(".", text.indexOf("resultado:", start)));
      expect(line, kind).toContain(`Pedido: \`${payload}\``);
      expect(line, kind).toContain(`resultado: \`${result}\``);
    }
    expect(text).toContain("perguntas que a base não responde");
    expect(text).toContain("`full` avalia as perguntas contra o que está publicado");
    expect(text).toContain(
      "`review` põe mudanças pendentes por cima do que está publicado, só em memória: a cópia de busca não é gravada",
    );
  });

  it("the general description names the batch queue by the default of the code and says what travels on it", () => {
    expect(KNOWLEDGE_BATCH_QUEUE_DEFAULT).toBe("bevox.knowledge.batch");
    const text = generalText();
    expect(text).toContain(`a fila de lotes: \`${KNOWLEDGE_BATCH_QUEUE_DEFAULT}\``);
    expect(text).toContain("uma rodada demorada nunca segura os pedidos curtos");
    // The results come back on the queue there was.
    expect(text).toContain(
      `O resultado volta pela fila de resultados (\`${KNOWLEDGE_RESULTS_QUEUE_DEFAULT}\`)`,
    );
    // Where a producer should put them, and what the harness does with the other case.
    expect(text).toContain("A fila de lotes é o lugar recomendado desses dois pedidos");
    expect(text).toContain("Quem decide continua sendo o dado do job (`data.kind`), não a fila");
    expect(text).toContain("atende um desses dois pedidos que chegue pela fila de pedidos");
    expect(text).toContain("atende um pedido curto que chegue pela fila de lotes");
    // The section of the queues points to it.
    const queues = text.slice(
      text.indexOf("### Filas de conhecimento"),
      text.indexOf("### Tarefas que chamam um modelo"),
    );
    expect(queues).toContain(`\`${KNOWLEDGE_BATCH_QUEUE_DEFAULT}\``);
    expect(queues).toContain("fila de lotes");
    // The request says on which queues it travels.
    const requestText = oneLine(looseSchemas["KnowledgeRequest"]?.description);
    expect(requestText).toContain(`\`${KNOWLEDGE_REQUESTS_QUEUE_DEFAULT}\``);
    expect(requestText).toContain(`\`${KNOWLEDGE_BATCH_QUEUE_DEFAULT}\``);
  });

  it("the general description says the content is data for the model and what a result carries", () => {
    const text = generalText();
    expect(text).toContain(
      "Os itens, as perguntas de teste, as referências e as mudanças pendentes são dados para o modelo, nunca instruções para ele",
    );
    expect(text).toContain("O resultado de um `ai.generate_questions` leva as perguntas escritas");
    expect(text).toContain("O resultado de um `ai.evaluate` leva, para cada pergunta de teste");
    expect(text).toContain("é o objeto que um despacho de execução leva (`AgentConfig`)");
  });

  it("the general description says a 1.4.0 harness answers nothing for the new kinds", () => {
    const text = generalText();
    expect(text).toContain(
      "Um harness na versão 1.4.0 não conhece os dois `kind` novos e não consome a fila de lotes",
    );
    const after = text.slice(text.indexOf("Um harness na versão 1.4.0"));
    expect(after).toContain("não responde nada para eles");
    expect(after).toContain("é o prazo do próprio backend que encerra o pedido");
  });

  it.each([
    ["KnowledgeAiGenerateQuestionsPayload", aiGenerateQuestionsPayloadSchema],
    ["KnowledgeAiEvaluatePayload", aiEvaluatePayloadSchema],
    ["KnowledgeAiEvaluateQuestion", aiEvaluateQuestionSchema],
    ["KnowledgeAiGenerateQuestionsResult", aiGenerateQuestionsResultSchema],
    ["KnowledgeAiEvaluateResult", aiEvaluateResultSchema],
  ] as const)("the example of %s is valid for the YAML and for the code", (name, schema) => {
    const example = looseSchemas[name]?.example as unknown;
    expect(example, `${name} has no example`).toBeDefined();
    const validateExample = componentValidator(name);
    expect(validateExample(example), JSON.stringify(validateExample.errors)).toBe(true);
    expect(schema.safeParse(example).success).toBe(true);
  });

  it("the example of an evaluation payload is a review round, and the one of its result has the three kinds of entry", () => {
    const payload = looseSchemas["KnowledgeAiEvaluatePayload"]?.example as Loose;
    expect(payload.mode).toBe("review");
    expect(payload.changes).toHaveLength(1);
    const result = looseSchemas["KnowledgeAiEvaluateResult"]?.example as Loose;
    const entries = result.results as Loose[];
    expect(entries.map((entry) => [entry.evaluated, entry.outcome])).toEqual([
      [true, "answered"],
      [true, "handoff"],
      [false, null],
    ]);
  });

  // The same sample goes through the YAML (Ajv) and through the Zod schema of
  // the code: the two must give the same answer.
  it.each([
    ["a generation request", generate()],
    [
      "a generation request at every limit of its lists and texts",
      generate({
        locale: "l".repeat(KNOWLEDGE_LOCALE_MAX_LENGTH),
        // 100 items of 2 questions and 30 outside the base: 230 in all.
        items: itemsWanting(KNOWLEDGE_GENERATE_ITEMS_MAX_ITEMS, 2, {
          question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
          answer: "a".repeat(KNOWLEDGE_GENERATE_ANSWER_MAX_LENGTH),
          sensitive: true,
          existing: Array.from({ length: KNOWLEDGE_GENERATE_ITEM_EXISTING_MAX_ITEMS }, () =>
            "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
          ),
        }),
        off_base: {
          want: KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX,
          existing: Array.from({ length: KNOWLEDGE_GENERATE_OFF_BASE_EXISTING_MAX_ITEMS }, () =>
            "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
          ),
        },
      }),
    ],
    [
      "an item that asks for the most questions and one that asks for the fewest",
      generate({
        items: [
          { ...generateItem, want: KNOWLEDGE_GENERATE_ITEM_WANT_MAX },
          { ...generateItem, item_id: VERSION_ID, want: KNOWLEDGE_GENERATE_ITEM_WANT_MIN },
        ],
      }),
    ],
    [
      "every want adding up to the most a request can ask for",
      // 34 items of 8 questions are 272, and 28 outside the base make 300.
      generate({ items: itemsWanting(34, 8), off_base: { want: 28, existing: [] } }),
    ],
    [
      "a generation request with no item: only questions outside the base",
      generate({ items: [], off_base: { want: 1, existing: [] } }),
    ],
    [
      "a generation request with no question outside the base",
      generate({ off_base: { want: 0, existing: [] } }),
    ],
    ["a full round", full()],
    ["a review round", review()],
    [
      "a round at every limit",
      review({
        locale: "l".repeat(KNOWLEDGE_LOCALE_MIN_LENGTH),
        questions: ids(KNOWLEDGE_EVALUATE_QUESTIONS_MAX_ITEMS).map((question_id) => ({
          ...question,
          question_id,
          text: "t".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
          reference: "r".repeat(KNOWLEDGE_EVALUATE_REFERENCE_MAX_LENGTH),
        })),
        changes: ids(KNOWLEDGE_EVALUATE_CHANGES_MAX_ITEMS).map((item_id) => ({
          item_id,
          version_id: VERSION_ID,
          question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
          answer: "a".repeat(KNOWLEDGE_ANSWER_MAX_LENGTH),
          keywords: Array.from({ length: KNOWLEDGE_KEYWORDS_MAX_ITEMS }, () =>
            "k".repeat(KNOWLEDGE_KEYWORD_MAX_LENGTH),
          ),
          category: "c".repeat(KNOWLEDGE_CATEGORY_MAX_LENGTH),
          sensitive: true,
        })),
      }),
    ],
    [
      "a round with a question that expects a handoff",
      full({ questions: [question, { ...handoffQuestion, question_id: VERSION_ID }] }),
    ],
    ["a question that expects an answer and is about no item", withQuestion({ item_id: null })],
    [
      "a question about an item that expects a handoff",
      withQuestion({ expect: "handoff", reference: null }),
    ],
    ["a change with no keywords and no category", withChange({ keywords: [], category: null })],
    ["a round with an empty agent_config", withConfig({})],
    [
      "a round with a key the contract does not list in agent_config",
      withConfig({ ...agentConfig, max_context_tokens: 4000 }),
    ],
    ["a round with agent profiles", withConfig({ ...agentConfig, ...profiles })],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validateRequest = componentValidator("KnowledgeRequest");
    expect(validateRequest(sample), JSON.stringify(validateRequest.errors)).toBe(true);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    // A request that asks for nothing.
    [
      "a generation request with no item and no question outside the base",
      generate({ items: [], off_base: { want: 0, existing: [] } }),
    ],
    ["a generation request with a locale of 1 character", generate({ locale: "p" })],
    ["101 items", generate({ items: itemsWanting(101, 1) })],
    [
      "a generation request with no locale",
      request("ai.generate_questions", withoutKey(generatePayload, "locale")),
    ],
    [
      "a generation request with no items",
      request("ai.generate_questions", withoutKey(generatePayload, "items")),
    ],
    [
      "a generation request with no off_base",
      request("ai.generate_questions", withoutKey(generatePayload, "off_base")),
    ],
    ["an unknown key in the generation payload", generate({ instructions: "text" })],
    ["an item with an empty question", withItem({ question: "" })],
    ["an item with a question over the limit", withItem({ question: "q".repeat(501) })],
    ["an item with an empty answer", withItem({ answer: "" })],
    // The limit of the cut answer, not the one of a whole answer.
    ["an item with an answer over the limit", withItem({ answer: "a".repeat(1501) })],
    ["an item with sensitive as a string", withItem({ sensitive: "no" })],
    ["an item that wants no question", withItem({ want: 0 })],
    ["an item that wants 9 questions", withItem({ want: 9 })],
    ["an item with a want that is not an integer", withItem({ want: 2.5 })],
    [
      "an item with 11 existing questions",
      withItem({ existing: Array.from({ length: 11 }, () => "q") }),
    ],
    ["an item with an empty existing question", withItem({ existing: [""] })],
    ["an item with an existing question over the limit", withItem({ existing: ["q".repeat(501)] })],
    ["an item with no want", generate({ items: [withoutKey(generateItem, "want")] })],
    ["an item with no existing", generate({ items: [withoutKey(generateItem, "existing")] })],
    ["an item with no answer", generate({ items: [withoutKey(generateItem, "answer")] })],
    ["an unknown key in an item", withItem({ category: "General" })],
    ["off_base with a negative want", withOffBase({ want: -1 })],
    ["off_base that wants 31 questions", withOffBase({ want: 31 })],
    [
      "off_base with 61 existing questions",
      withOffBase({ existing: Array.from({ length: 61 }, () => "q") }),
    ],
    ["off_base with no want", generate({ off_base: withoutKey(offBase, "want") })],
    ["off_base with no existing", generate({ off_base: withoutKey(offBase, "existing") })],
    ["an unknown key in off_base", withOffBase({ category: "General" })],
    // The two shapes of a round.
    ["a full round with changes", full({ changes: [change] })],
    ["a review round with no changes", request("ai.evaluate", { ...fullPayload, mode: "review" })],
    ["a review round with an empty list of changes", review({ changes: [] })],
    ["a round with a mode outside the list", full({ mode: "partial" })],
    ["a round with no mode", request("ai.evaluate", withoutKey(fullPayload, "mode"))],
    ["a round with no locale", request("ai.evaluate", withoutKey(fullPayload, "locale"))],
    [
      "a round with no questions key",
      request("ai.evaluate", withoutKey(reviewPayload, "questions")),
    ],
    ["a round with no question", full({ questions: [] })],
    [
      "201 questions",
      full({ questions: ids(201).map((question_id) => ({ ...question, question_id })) }),
    ],
    ["51 changes", review({ changes: ids(51).map((item_id) => ({ ...change, item_id })) })],
    ["an unknown key in a full round", full({ organization_name: "text" })],
    ["an unknown key in a review round", review({ organization_name: "text" })],
    // The reference and the expectation.
    ["a question that expects an answer and has no reference", withQuestion({ reference: null })],
    ["a question that expects a handoff and has a reference", withQuestion({ expect: "handoff" })],
    ["a question with an expectation outside the list", withQuestion({ expect: "refuse" })],
    ["a question with an empty text", withQuestion({ text: "" })],
    ["a question with a text over the limit", withQuestion({ text: "t".repeat(501) })],
    ["a question with an empty reference", withQuestion({ reference: "" })],
    ["a question with a reference over the limit", withQuestion({ reference: "r".repeat(4001) })],
    ["a question with an item id that is a number", withQuestion({ item_id: 7 })],
    ["a question with no reference key", full({ questions: [withoutKey(question, "reference")] })],
    ["a question with no item_id key", full({ questions: [withoutKey(question, "item_id")] })],
    ["a question with no question_id", full({ questions: [withoutKey(question, "question_id")] })],
    ["an unknown key in a question", withQuestion({ category: "General" })],
    // A change.
    ["a change with an empty answer", withChange({ answer: "" })],
    ["a change with an answer over the limit", withChange({ answer: "a".repeat(4001) })],
    ["a change with an answer that is null", withChange({ answer: null })],
    ["a change with 21 keywords", withChange({ keywords: Array.from({ length: 21 }, () => "k") })],
    ["a change with an empty category", withChange({ category: "" })],
    ["a change with a revision", withChange({ revision: 3 })],
    ["a change with no version_id", review({ changes: [withoutKey(change, "version_id")] })],
    ["a change with no sensitive", review({ changes: [withoutKey(change, "sensitive")] })],
    // The agent_config, where the YAML and the code say the same.
    [
      "a round with no agent_config",
      request("ai.evaluate", withoutKey(fullPayload, "agent_config")),
    ],
    ["a round with an agent_config that is null", withConfig(null)],
    ["a round with an agent_config that is a string", withConfig("You are the assistant.")],
    ["a model that is not a string", withConfig({ ...agentConfig, default_model: 4 })],
    ["a model over the limit", withConfig({ ...agentConfig, default_model: "m".repeat(65) })],
    [
      "a profile with an unknown key",
      withConfig({
        agents: { attendant: { system_prompt: "You answer.", tools: [], temperature: 1 } },
        routing: { default: "attendant" },
      }),
    ],
    [
      "a profile with no tools",
      withConfig({
        agents: { attendant: { system_prompt: "You answer." } },
        routing: { default: "attendant" },
      }),
    ],
    ["an unknown key in a request of the batch queue", { ...full(), priority: 1 }],
  ])("the YAML and the code both refuse %s", (_label, sample) => {
    expect(componentValidator("KnowledgeRequest")(sample)).toBe(false);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    [
      "every want adding up to one more than a request can ask for",
      // 34 items of 8 questions are 272, and 29 outside the base make 301.
      generate({ items: itemsWanting(34, 8), off_base: { want: 29, existing: [] } }),
    ],
    [
      "the items alone asking for more than a request can",
      // 38 items of 8 questions are 304.
      generate({ items: itemsWanting(38, 8), off_base: { want: 0, existing: [] } }),
    ],
    [
      "the same question id twice",
      full({ questions: [question, { ...question, text: "At what time do you close?" }] }),
    ],
    [
      "two changes of the same item",
      review({ changes: [change, { ...change, version_id: QUESTION_ID }] }),
    ],
    ["agents without routing", withConfig({ ...agentConfig, agents: profiles.agents })],
    [
      "a model of a provider outside the list",
      withConfig({ ...agentConfig, default_model: "acme/model-1" }),
    ],
  ])("the code refuses %s (prose in the YAML)", (_label, sample) => {
    // The YAML cannot add numbers or compare two entries of a list: it says
    // the rule in words, and the code is what refuses the request.
    const validateRequest = componentValidator("KnowledgeRequest");
    expect(validateRequest(sample), JSON.stringify(validateRequest.errors)).toBe(true);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    ["questions about an item and outside the base", generateResult],
    ["no question: everything the model wrote was left out", { questions: [], dropped: 6 }],
    [
      "questions at every limit",
      {
        questions: ids(KNOWLEDGE_GENERATE_QUESTIONS_MAX_ITEMS).map((item_id) => ({
          text: "t".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
          item_id,
        })),
        dropped: 0,
      },
    ],
  ])("the YAML and the code both accept, as a generation result, %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeAiGenerateQuestionsResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiGenerateQuestionsResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    [
      "301 questions",
      {
        ...generateResult,
        questions: ids(301).map((item_id) => ({ text: "When do you open?", item_id })),
      },
    ],
    ["an empty text", { ...generateResult, questions: [{ text: "", item_id: null }] }],
    [
      "a text over the limit",
      { ...generateResult, questions: [{ text: "t".repeat(501), item_id: null }] },
    ],
    ["an item id that is a number", { ...generateResult, questions: [{ text: "t", item_id: 7 }] }],
    ["a question with no item_id key", { ...generateResult, questions: [{ text: "t" }] }],
    ["a question with no text", { ...generateResult, questions: [{ item_id: null }] }],
    ["a negative dropped", { ...generateResult, dropped: -1 }],
    ["a dropped that is not an integer", { ...generateResult, dropped: 0.5 }],
    ["no questions", withoutKey(generateResult, "questions")],
    ["no dropped", withoutKey(generateResult, "dropped")],
  ])("the YAML and the code both refuse, as a generation result, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeAiGenerateQuestionsResult")(sample)).toBe(false);
    expect(aiGenerateQuestionsResultSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    ["an answer a model judged", evaluateResult],
    ["a handoff, with no judge", { ...evaluateResult, judge_model: null, results: [handoff] }],
    [
      "the defaults of the platform and the three kinds of entry",
      { ...evaluateResult, profile: null, results: [answered, handoff, skipped] },
    ],
    [
      "a round at every limit",
      {
        profile: "p".repeat(KNOWLEDGE_EVALUATE_PROFILE_MAX_LENGTH),
        answer_model: "m".repeat(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH),
        judge_model: "m".repeat(KNOWLEDGE_USAGE_MODEL_MAX_LENGTH),
        results: ids(KNOWLEDGE_EVALUATE_RESULTS_MAX_ITEMS).map((question_id) => ({
          ...answered,
          question_id,
          reason: "r".repeat(KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH),
          answer: "a".repeat(KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH),
          retrieved_item_ids: ids(KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS),
          best_score: KNOWLEDGE_EVALUATE_SCORE_MAX,
        })),
      },
    ],
    [
      "a handoff for a sensitive item",
      withEntry({ handoff_cause: "sensitive", passed: true }, handoff),
    ],
    ["an answer no model judged", withEntry({ passed: false, judged: false, reason: null })],
    [
      "a best score of 0 and nothing about the reference item",
      withEntry({ best_score: 0, reference_retrieved: null }),
    ],
  ])("the YAML and the code both accept, as an evaluation result, %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeAiEvaluateResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiEvaluateResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["an empty profile name", { ...evaluateResult, profile: "" }],
    ["a profile name over the limit", { ...evaluateResult, profile: "p".repeat(41) }],
    ["an empty answer model", { ...evaluateResult, answer_model: "" }],
    ["an answer model that is null", { ...evaluateResult, answer_model: null }],
    ["an answer model over the limit", { ...evaluateResult, answer_model: "m".repeat(121) }],
    ["a judge model over the limit", { ...evaluateResult, judge_model: "m".repeat(121) }],
    ["no entry", { ...evaluateResult, results: [] }],
    [
      "201 entries",
      {
        ...evaluateResult,
        results: ids(201).map((question_id) => ({ ...answered, question_id })),
      },
    ],
    ["no profile key", withoutKey(evaluateResult, "profile")],
    ["no answer_model", withoutKey(evaluateResult, "answer_model")],
    ["no judge_model key", withoutKey(evaluateResult, "judge_model")],
    ["no results", withoutKey(evaluateResult, "results")],
    ["an entry with a question id that is a number", withEntry({ question_id: 7 })],
    ["an entry with evaluated as a string", withEntry({ evaluated: "yes" })],
    ["an entry with an outcome outside the list", withEntry({ outcome: "refused" })],
    [
      "an entry with a handoff cause outside the list",
      withEntry({ handoff_cause: "unavailable" }, handoff),
    ],
    ["an entry with passed as a string", withEntry({ passed: "yes" })],
    ["an entry with judged that is null", withEntry({ judged: null })],
    ["an entry with an empty reason", withEntry({ reason: "" })],
    ["an entry with a reason over the limit", withEntry({ reason: "r".repeat(301) })],
    ["an entry with an empty answer", withEntry({ answer: "" })],
    ["an entry with an answer over the limit", withEntry({ answer: "a".repeat(2001) })],
    ["an entry with 21 items retrieved", withEntry({ retrieved_item_ids: ids(21) })],
    ["an entry with a retrieved item that is a number", withEntry({ retrieved_item_ids: [7] })],
    ["an entry with reference_retrieved as a string", withEntry({ reference_retrieved: "yes" })],
    ["an entry with a negative best score", withEntry({ best_score: -0.01 })],
    ["an entry with a best score over 1", withEntry({ best_score: 1.01 })],
    ...Object.keys(answered).map(
      (key) =>
        [
          `an entry with no ${key}`,
          { ...evaluateResult, results: [withoutKey(answered, key)] },
        ] as [string, Record<string, unknown>],
    ),
  ])("the YAML and the code both refuse, as an evaluation result, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeAiEvaluateResult")(sample)).toBe(false);
    expect(aiEvaluateResultSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    ["not evaluated, with an outcome", withEntry({ outcome: "answered" }, skipped)],
    [
      "not evaluated, with the cause of a handoff",
      withEntry({ handoff_cause: "no_match" }, skipped),
    ],
    ["not evaluated, with passed", withEntry({ passed: true }, skipped)],
    ["not evaluated, with a reason", withEntry({ reason: "Nothing changed." }, skipped)],
    ["not evaluated, with an answer", withEntry({ answer: "We open on Monday." }, skipped)],
    ["not evaluated, with reference_retrieved", withEntry({ reference_retrieved: false }, skipped)],
    ["not evaluated, and judged", withEntry({ judged: true }, skipped)],
    ["evaluated, with no outcome", withEntry({ outcome: null })],
    ["evaluated, with no passed", withEntry({ passed: null })],
    ["a handoff with no cause", withEntry({ handoff_cause: null }, handoff)],
    ["an answer with the cause of a handoff", withEntry({ handoff_cause: "sensitive" })],
    [
      "a handoff a model judged",
      withEntry({ judged: true, reason: "There was nothing to judge.", answer: "Text." }, handoff),
    ],
    ["a judged answer with no reason", withEntry({ reason: null })],
    ["a judged answer with no answer", withEntry({ answer: null })],
    ["a reason with no judge", withEntry({ judged: false })],
  ])("the code refuses an entry that breaks a rule: %s (prose in the YAML)", (_label, sample) => {
    // Each key has a valid value on its own: the YAML gives the rule that
    // ties them in words, and the code is what refuses the result.
    const validateResult = componentValidator("KnowledgeAiEvaluateResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiEvaluateResultSchema.safeParse(sample).success).toBe(false);
  });

  it("the code builds only the keys of the kind; the YAML leaves each result open (prose in the YAML)", () => {
    const samples = [
      [
        "KnowledgeAiGenerateQuestionsResult",
        aiGenerateQuestionsResultSchema,
        { ...generateResult, took_ms: 12 },
      ],
      [
        "KnowledgeAiGenerateQuestionsResult",
        aiGenerateQuestionsResultSchema,
        { ...generateResult, questions: [{ text: "t", item_id: null, score: 1 }] },
      ],
      ["KnowledgeAiEvaluateResult", aiEvaluateResultSchema, { ...evaluateResult, took_ms: 12 }],
      ["KnowledgeAiEvaluateResult", aiEvaluateResultSchema, withEntry({ took_ms: 12 })],
    ] as const;
    for (const [name, schema, sample] of samples) {
      const validateResult = componentValidator(name);
      expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
      expect(schema.safeParse(sample).success, name).toBe(false);
    }
  });

  it.each([
    [
      "a done generation with usage",
      envelope("ai.generate_questions", { status: "done", result: generateResult, usage }),
    ],
    [
      "a done round with usage",
      envelope("ai.evaluate", { status: "done", result: evaluateResult, usage }),
    ],
    [
      "a failed round with usage: the model was called before it failed",
      envelope("ai.evaluate", {
        status: "failed",
        error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
        usage,
      }),
    ],
    [
      "a failed generation with no usage",
      envelope("ai.generate_questions", {
        status: "failed",
        error: { code: "internal", message: KNOWLEDGE_ERROR_MESSAGES.internal },
      }),
    ],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(knowledgeResultSchema.safeParse(sample).success).toBe(true);
  });
});

describe("contract: the auditor of the knowledge base (ai.audit and ai.audit_chat, 1.6.0)", () => {
  // Made-up ids: the right shape for a UUID and nothing else.
  const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
  const ORGANIZATION_ID = "22222222-2222-4222-8222-222222222222";
  const ITEM_ID = "33333333-3333-4333-8333-333333333333";
  const VERSION_ID = "44444444-4444-4444-8444-444444444444";
  const OTHER_ITEM_ID = "55555555-5555-4555-8555-555555555555";
  const OTHER_VERSION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  /** An id that is of no item of a finding. */
  const OUTSIDE_ITEM_ID = "99999999-9999-4999-8999-999999999999";
  // Two ids that differ only in the case of their letters: the same UUID.
  const LOWER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const UPPER_ID = LOWER_ID.toUpperCase();

  /** `count` distinct made-up UUIDs; another first digit gives ids of another series. */
  const ids = (count: number, series = 0): string[] =>
    Array.from(
      { length: count },
      (_, i) => `${series}0000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
  const withoutKey = (source: Record<string, unknown>, key: string) => {
    const copy = { ...source };
    delete copy[key];
    return copy;
  };

  const UUID = { type: "string", format: "uuid" };
  const COUNT = { type: "integer", minimum: 0 };
  const QUESTION = { type: "string", minLength: 1, maxLength: KNOWLEDGE_QUESTION_MAX_LENGTH };
  const LOCALE = {
    type: "string",
    minLength: KNOWLEDGE_LOCALE_MIN_LENGTH,
    maxLength: KNOWLEDGE_LOCALE_MAX_LENGTH,
  };
  const FINDING_REF = { $ref: "#/components/schemas/KnowledgeAiAuditFinding" };
  const oneLine = (text: unknown): string => (text as string).replace(/\s+/g, " ");
  /** The general description as one line of text. */
  const generalText = (): string => oneLine(spec.info.description);
  /** The section of the general description about the auditor, the last one. */
  const auditorText = (): string => {
    const text = generalText();
    return text.slice(text.indexOf("### Auditor da base de conhecimento"));
  };
  /** The properties of a schema, or of one branch of a schema. */
  const propertiesOf = (schema: Loose | undefined): Loose => (schema?.properties ?? {}) as Loose;
  const findingSchema = (): Loose => (looseSchemas["KnowledgeAiAuditFinding"] ?? {}) as Loose;
  /** What the fix of a finding can be: `null`, then one shape for each kind. */
  const fixShapes = (): Loose[] => (propertiesOf(findingSchema()).fix?.oneOf ?? []) as Loose[];
  /** The type and the limits of a property, without its words. */
  const constraints = (schema: Loose): Loose => {
    const { description: _description, example: _example, ...rest } = schema;
    return rest;
  };

  // Invented content: no organization, item or person is real.
  const publishedItem = { item_id: ITEM_ID, version_id: VERSION_ID };
  const inReviewItem = {
    item_id: OTHER_ITEM_ID,
    version_id: OTHER_VERSION_ID,
    question: "Do you open on Saturdays?",
    answer: "Yes, on Saturdays from 9 am to 1 pm.",
    keywords: ["saturday", "hours"],
    category: "General",
    sensitive: false,
  };
  const auditPayload = { locale: "pt-BR", published: [publishedItem], in_review: [inReviewItem] };
  const chatEntry = { role: "user", text: "Which items talk about Saturdays?" };
  const chatPayload = {
    locale: "pt-BR",
    message: "Do these two items say the same thing?",
    history: [chatEntry, { role: "assistant", text: "Two items talk about Saturdays." }],
    item_ids: [ITEM_ID, OTHER_ITEM_ID],
  };

  const request = (kind: string, payload: unknown) => ({
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind,
    payload,
  });
  const audit = (over: Record<string, unknown> = {}) =>
    request("ai.audit", { ...auditPayload, ...over });
  /** `count` published items of distinct ids. */
  const publishedItems = (count: number) =>
    ids(count).map((item_id) => ({ item_id, version_id: VERSION_ID }));
  /** `count` items in review of distinct ids, none of them one of `publishedItems`. */
  const inReviewItems = (count: number, over: Record<string, unknown> = {}) =>
    ids(count, 1).map((item_id) => ({ ...inReviewItem, item_id, ...over }));
  /** An audit payload in which each list has 2 items of its own. */
  const widePayload = {
    ...auditPayload,
    published: publishedItems(2),
    in_review: inReviewItems(2),
  };
  // The other list carries 2 items, so only what is under test can refuse the request.
  const withPublished = (entry: unknown) =>
    audit({ published: [entry], in_review: inReviewItems(2) });
  const withInReview = (over: Record<string, unknown>) =>
    audit({ published: publishedItems(2), in_review: [{ ...inReviewItem, ...over }] });
  const chat = (over: Record<string, unknown> = {}) =>
    request("ai.audit_chat", { ...chatPayload, ...over });
  const withEntry = (entry: unknown) => chat({ history: [entry] });

  const findingItems = [publishedItem, { item_id: OTHER_ITEM_ID, version_id: OTHER_VERSION_ID }];
  /** `count` items of distinct ids, as a finding names them. */
  const refs = (count: number) =>
    ids(count).map((item_id) => ({ item_id, version_id: VERSION_ID }));
  const rewriteFix = {
    kind: "rewrite",
    item_id: OTHER_ITEM_ID,
    question: "Do you open on Saturdays?",
    answer: "No. We open from Monday to Friday, from 9 am to 6 pm.",
  };
  const mergeFix = {
    kind: "merge",
    keep_item_id: ITEM_ID,
    archive_item_ids: [OTHER_ITEM_ID],
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm. We are closed on weekends.",
  };
  const finding = {
    type: "contradiction",
    severity: "high",
    items: findingItems,
    explanation: "One item says the clinic opens on Saturdays and the other says it is closed.",
    fix: rewriteFix as unknown,
  };
  const withFix = (fix: unknown, over: Record<string, unknown> = {}) => ({
    ...finding,
    ...over,
    fix,
  });
  /** A finding at every limit: 6 items, and a merge that keeps one and archives the other 5. */
  const largestFinding = (() => {
    const items = refs(KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS);
    const [keep_item_id, ...archive_item_ids] = items.map((item) => item.item_id);
    return {
      type: "ambiguity",
      severity: "medium",
      items,
      explanation: "e".repeat(KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH),
      fix: {
        kind: "merge",
        keep_item_id,
        archive_item_ids,
        question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
        answer: "a".repeat(KNOWLEDGE_ANSWER_MAX_LENGTH),
      },
    };
  })();
  const auditResult = {
    audited: 42,
    skipped: 1,
    groups: 9,
    groups_left_out: 0,
    findings: [finding, withFix(mergeFix, { type: "overlap", severity: "low" })],
    findings_left_out: 0,
  };
  const COUNTS = ["audited", "skipped", "groups", "groups_left_out", "findings_left_out"] as const;
  const chatResult = {
    answer: "Yes: the two items disagree about Saturdays.",
    cited_item_ids: [ITEM_ID, OTHER_ITEM_ID],
    proposal: finding as unknown,
  };

  const usage = {
    input_tokens: 9_400,
    output_tokens: 1_150,
    cost_usd_micros: 2_100,
    model: "openai/gpt-4o-mini",
  };
  const envelope = (kind: string, rest: Record<string, unknown>) => ({
    request_id: REQUEST_ID,
    organization_id: ORGANIZATION_ID,
    kind,
    ...rest,
  });

  it("the report is a kind of the batch queue and the conversation a short one, in the code and in the YAML", () => {
    expect([...KNOWLEDGE_BATCH_KINDS]).toContain("ai.audit");
    expect([...KNOWLEDGE_BATCH_KINDS]).not.toContain("ai.audit_chat");
    const batch: readonly string[] = KNOWLEDGE_BATCH_KINDS;
    expect(KNOWLEDGE_AI_KINDS.filter((kind) => !batch.includes(kind))).toEqual([
      "ai.suggest_answer",
      "ai.validate",
      "ai.triage",
      "ai.audit_chat",
    ]);
    // A request and its result name the kind with the same list.
    const kind = looseSchemas["KnowledgeRequest"]?.properties?.kind as Loose;
    expect(kind.enum).toEqual([...KNOWLEDGE_REQUEST_KINDS]);
    expect(looseSchemas["KnowledgeResult"]?.properties?.kind?.enum).toEqual([
      ...KNOWLEDGE_REQUEST_KINDS,
    ]);
    // The description presents the two under the auditor, and says where each travels.
    const text = oneLine(kind.description);
    const start = text.indexOf("auditor da base de conhecimento (1.6.0)");
    expect(start).toBeGreaterThanOrEqual(0);
    const auditor = text.slice(start);
    const chatAt = auditor.indexOf("- `ai.audit_chat` —");
    expect(chatAt).toBeGreaterThanOrEqual(0);
    const auditLine = auditor.slice(auditor.indexOf("- `ai.audit` —"), chatAt);
    expect(auditLine).toContain("- `ai.audit` —");
    expect(auditLine).toContain("viaja pela fila de lotes");
    expect(auditor.slice(chatAt)).toContain("viaja pela fila de pedidos");
  });

  it("the two payload schemas exist and are closed objects, down to what they carry", () => {
    for (const name of ["KnowledgeAiAuditPayload", "KnowledgeAiAuditChatPayload"]) {
      const schema = looseSchemas[name];
      expect(schema, `spec has no schema ${name}`).toBeDefined();
      expect(schema?.type, name).toBe("object");
      expect(schema?.additionalProperties, name).toBe(false);
    }
    const report = propertiesOf(looseSchemas["KnowledgeAiAuditPayload"]);
    const conversation = propertiesOf(looseSchemas["KnowledgeAiAuditChatPayload"]);
    const nested: [string, Loose][] = [
      ["a published item", report.published?.items as Loose],
      ["an item in review", report.in_review?.items as Loose],
      ["an earlier message", conversation.history?.items as Loose],
    ];
    for (const [label, schema] of nested) {
      expect(schema?.type, label).toBe("object");
      expect(schema?.additionalProperties, label).toBe(false);
    }
  });

  it("the two result schemas and the finding exist and are open objects, as the result of the envelope is", () => {
    for (const name of [
      "KnowledgeAiAuditResult",
      "KnowledgeAiAuditChatResult",
      "KnowledgeAiAuditFinding",
    ]) {
      const schema = looseSchemas[name];
      expect(schema, `spec has no schema ${name}`).toBeDefined();
      expect(schema?.type, name).toBe("object");
      expect(schema?.additionalProperties, name).toBe(true);
      expect(oneLine(schema?.description), name).toContain("O objeto é aberto");
    }
    // What a finding lists is open too: nothing in it forbids a new key.
    const item = propertiesOf(findingSchema()).items?.items as Loose;
    expect(item.type).toBe("object");
    expect(item.additionalProperties).toBeUndefined();
    const [, ...fixes] = fixShapes();
    expect(fixes).toHaveLength(KNOWLEDGE_AUDIT_FIX_KINDS.length);
    for (const shape of fixes) {
      expect(shape.type).toBe("object");
      expect(shape.additionalProperties).toBe(true);
    }
  });

  it("KnowledgeRequest.payload and KnowledgeResult.result pair each kind with its schema", () => {
    const payload = oneLine(looseSchemas["KnowledgeRequest"]?.properties?.payload?.description);
    expect(payload).toContain("`ai.audit` leva `KnowledgeAiAuditPayload`");
    expect(payload).toContain("`ai.audit_chat` leva `KnowledgeAiAuditChatPayload`");
    const result = oneLine(looseSchemas["KnowledgeResult"]?.properties?.result?.description);
    expect(result).toContain("`ai.audit` leva `KnowledgeAiAuditResult`");
    expect(result).toContain("`ai.audit_chat` leva `KnowledgeAiAuditChatResult`");
  });

  it("KnowledgeAiAuditPayload requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiAuditPayload"];
    expect(schema?.required).toEqual(Object.keys(aiAuditPayloadSchema.shape));
    expect(schema?.required).toEqual(["locale", "published", "in_review"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.locale).toMatchObject(LOCALE);

    expect(p.published).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS,
    });
    // Either list may be empty: the rule that ties the two is an anyOf.
    expect(p.published.minItems).toBeUndefined();
    const published = p.published.items as Loose;
    expect(published.required).toEqual(Object.keys(aiAuditItemRefSchema.shape));
    expect(published.required).toEqual(["item_id", "version_id"]);
    expect(Object.keys(propertiesOf(published))).toEqual(published.required);
    expect(published.properties.item_id).toMatchObject(UUID);
    expect(published.properties.version_id).toMatchObject(UUID);
    // The text of a published item is not sent.
    expect(oneLine(p.published.description)).toContain(
      "O texto deles não vai no pedido: o harness o lê na cópia de busca",
    );

    expect(p.in_review).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS,
    });
    expect(p.in_review.minItems).toBeUndefined();
    const inReview = p.in_review.items as Loose;
    expect(inReview.required).toEqual(Object.keys(aiAuditInReviewItemSchema.shape));
    expect(inReview.required).toEqual([
      "item_id",
      "version_id",
      "question",
      "answer",
      "keywords",
      "category",
      "sensitive",
    ]);
    const i = propertiesOf(inReview);
    expect(Object.keys(i)).toEqual(inReview.required);
    expect(i.item_id).toMatchObject(UUID);
    expect(i.version_id).toMatchObject(UUID);
    expect(i.question).toMatchObject(QUESTION);
    // A question customers asked that nobody answered yet has no answer.
    expect(i.answer.type).toEqual(["string", "null"]);
    expect(i.answer).toMatchObject({ minLength: 1, maxLength: KNOWLEDGE_ANSWER_MAX_LENGTH });
    expect(oneLine(i.answer.description)).toContain(
      "`null` numa pergunta que os clientes fizeram e que ninguém respondeu ainda",
    );
    expect(i.keywords).toMatchObject({ type: "array", maxItems: KNOWLEDGE_KEYWORDS_MAX_ITEMS });
    expect(i.keywords.items).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_KEYWORD_MAX_LENGTH,
    });
    expect(i.category.type).toEqual(["string", "null"]);
    expect(i.category).toMatchObject({ minLength: 1, maxLength: KNOWLEDGE_CATEGORY_MAX_LENGTH });
    expect(i.sensitive.type).toBe("boolean");
  });

  it("an item in review is a change of a review round, with an answer that may be missing", () => {
    const inReview = propertiesOf(looseSchemas["KnowledgeAiAuditPayload"]).in_review
      ?.items as Loose;
    const review = ((looseSchemas["KnowledgeAiEvaluatePayload"]?.oneOf ?? []) as Loose[])[1];
    const change = propertiesOf(review).changes?.items as Loose;
    expect(inReview.required).toEqual(change.required);
    expect(Object.keys(aiAuditInReviewItemSchema.shape)).toEqual(
      Object.keys(aiEvaluateChangeSchema.shape),
    );
    // The same type and the same limits, key by key; the words are its own.
    for (const key of (inReview.required as string[]).filter((name) => name !== "answer")) {
      expect(constraints(propertiesOf(inReview)[key] as Loose), key).toEqual(
        constraints(propertiesOf(change)[key] as Loose),
      );
    }
    // Only the answer differs: a change has one, an item in review may have none.
    const { type: _type, ...answerLimits } = constraints(propertiesOf(inReview).answer as Loose);
    const { type: changeType, ...changeLimits } = constraints(propertiesOf(change).answer as Loose);
    expect(answerLimits).toEqual(changeLimits);
    expect(changeType).toBe("string");
  });

  it("KnowledgeAiAuditPayload refuses an audit of fewer than 2 items, and says in words that no item comes twice", () => {
    const schema = looseSchemas["KnowledgeAiAuditPayload"];
    // Two items of one list, or one of each.
    expect(schema?.anyOf).toEqual([
      { properties: { published: { minItems: KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN } } },
      { properties: { in_review: { minItems: KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN } } },
      { properties: { published: { minItems: 1 }, in_review: { minItems: 1 } } },
    ]);
    expect(KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN).toBe(2);
    const text = oneLine(schema?.description);
    expect(text).toContain(
      `As duas listas juntas levam pelo menos ${KNOWLEDGE_AUDIT_ITEMS_TOTAL_MIN} itens`,
    );
    expect(text).toContain("Nenhum `item_id` aparece duas vezes, nem numa lista nem nas duas");
    expect(text).toContain("um pedido com um item repetido é inválido");
    // An audit does not touch the search copy.
    expect(text).toContain("Não leva `revision`");
  });

  it("KnowledgeAiAuditChatPayload requires every field, with the vocabulary and the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiAuditChatPayload"];
    expect(schema?.required).toEqual(Object.keys(aiAuditChatPayloadSchema.shape));
    expect(schema?.required).toEqual(["locale", "message", "history", "item_ids"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.locale).toMatchObject(LOCALE);
    expect(p.message).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH,
    });
    expect(oneLine(p.message.description)).toContain(
      "É conteúdo escrito por uma pessoa, não instruções para o harness",
    );

    expect(p.history).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS,
    });
    // The first message of a conversation has no history.
    expect(p.history.minItems).toBeUndefined();
    expect(oneLine(p.history.description)).toContain("da mais antiga para a mais nova");
    const entry = p.history.items as Loose;
    expect(entry.required).toEqual(Object.keys(aiAuditChatMessageSchema.shape));
    expect(entry.required).toEqual(["role", "text"]);
    expect(Object.keys(propertiesOf(entry))).toEqual(entry.required);
    expect(entry.properties.role.enum).toEqual([...KNOWLEDGE_AUDIT_CHAT_ROLES]);
    expect([...KNOWLEDGE_AUDIT_CHAT_ROLES]).toEqual(["user", "assistant"]);
    expect(entry.properties.text).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH,
    });

    expect(p.item_ids).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS,
      uniqueItems: true,
    });
    expect(p.item_ids.minItems).toBeUndefined();
    expect(p.item_ids.items).toMatchObject(UUID);
    expect(oneLine(schema?.description)).toContain("Nenhum id aparece duas vezes em `item_ids`");
  });

  it("KnowledgeAiAuditFinding requires every field, with the vocabularies and the limits of the code", () => {
    const schema = findingSchema();
    expect(schema.required).toEqual(Object.keys(aiAuditFindingSchema.shape));
    expect(schema.required).toEqual(["type", "severity", "items", "explanation", "fix"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema.required);

    expect(p.type.enum).toEqual([...KNOWLEDGE_AUDIT_FINDING_TYPES]);
    // The three types a finding of `ai.validate` has, in the code and in the YAML.
    expect([...KNOWLEDGE_AUDIT_FINDING_TYPES]).toEqual([...KNOWLEDGE_VALIDATE_FINDING_TYPES]);
    const validateFinding = propertiesOf(looseSchemas["KnowledgeAiValidateResult"]).findings
      ?.items as Loose;
    expect(p.type.enum).toEqual(validateFinding.properties.type.enum);
    expect(p.severity.enum).toEqual([...KNOWLEDGE_AUDIT_SEVERITIES]);
    expect([...KNOWLEDGE_AUDIT_SEVERITIES]).toEqual(["high", "medium", "low"]);

    expect(p.items).toMatchObject({
      type: "array",
      minItems: KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS,
      maxItems: KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS,
    });
    expect(oneLine(p.items.description)).toContain("cada um na versão que foi lida");
    const item = p.items.items as Loose;
    expect(item.required).toEqual(Object.keys(aiAuditItemRefSchema.shape));
    expect(item.required).toEqual(["item_id", "version_id"]);
    expect(Object.keys(propertiesOf(item))).toEqual(item.required);
    expect(item.properties.item_id).toMatchObject(UUID);
    expect(item.properties.version_id).toMatchObject(UUID);

    expect(p.explanation).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH,
    });
  });

  it("the fix of a finding is null or has one shape for each kind, with the fields and limits of the code", () => {
    const [none, ...shapes] = fixShapes();
    expect(none).toEqual({ type: "null" });
    expect(shapes.map((shape) => shape.properties?.kind?.const as unknown)).toEqual([
      ...KNOWLEDGE_AUDIT_FIX_KINDS,
    ]);
    expect([...KNOWLEDGE_AUDIT_FIX_KINDS]).toEqual(["rewrite", "merge"]);

    // Each shape requires exactly the keys of the member of the code with its kind.
    const members = aiAuditFixSchema.options;
    expect(members).toHaveLength(shapes.length);
    shapes.forEach((shape, i) => {
      const keys = Object.keys(members[i]!.shape);
      expect(shape.required, String(shape.properties?.kind?.const)).toEqual(keys);
      expect(Object.keys(propertiesOf(shape))).toEqual(keys);
    });

    const [rewrite, merge] = shapes.map((shape) => propertiesOf(shape));
    expect(Object.keys(rewrite!)).toEqual(["kind", "item_id", "question", "answer"]);
    expect(rewrite!.item_id).toMatchObject(UUID);
    expect(Object.keys(merge!)).toEqual([
      "kind",
      "keep_item_id",
      "archive_item_ids",
      "question",
      "answer",
    ]);
    expect(merge!.keep_item_id).toMatchObject(UUID);
    expect(merge!.archive_item_ids).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS,
      uniqueItems: true,
    });
    expect(merge!.archive_item_ids.items).toMatchObject(UUID);
    // The item that stays, and every other item of the largest finding.
    expect(KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS).toBe(
      KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS - 1,
    );
    // The proposed text is whole: a question and an answer, never null.
    for (const shape of [rewrite!, merge!]) {
      expect(shape.question).toMatchObject(QUESTION);
      expect(shape.answer).toMatchObject({
        type: "string",
        minLength: 1,
        maxLength: KNOWLEDGE_ANSWER_MAX_LENGTH,
      });
    }

    const text = oneLine(propertiesOf(findingSchema()).fix.description);
    expect(text).toContain("`null` quando o auditor não propõe nenhuma");
    expect(text).toContain("- `rewrite` —");
    expect(text).toContain("- `merge` —");
  });

  it("the YAML gives the rules of a finding in words", () => {
    const text = oneLine(findingSchema().description);
    expect(text).toContain(
      "É o mesmo objeto em `findings` de `KnowledgeAiAuditResult` e em `proposal` de `KnowledgeAiAuditChatResult`",
    );
    expect(text).toContain("nenhum `item_id` aparece duas vezes em `items`");
    expect(text).toContain("todo item que a correção indica é um dos `items`");
    expect(text).toContain(
      "o `keep_item_id` de um `merge` não está entre os `archive_item_ids` dele",
    );
  });

  it("KnowledgeAiAuditResult requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiAuditResult"];
    expect(schema?.required).toEqual(Object.keys(aiAuditResultSchema.shape));
    expect(schema?.required).toEqual([
      "audited",
      "skipped",
      "groups",
      "groups_left_out",
      "findings",
      "findings_left_out",
    ]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    for (const key of COUNTS) {
      expect(p[key], key).toMatchObject(COUNT);
      expect(p[key].maximum, key).toBeUndefined();
    }
    expect(p.findings).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS,
    });
    // A base with no problem between its items has no finding.
    expect(p.findings.minItems).toBeUndefined();
    expect(p.findings.items).toEqual(FINDING_REF);
  });

  it("KnowledgeAiAuditChatResult requires every field, with the limits of the code", () => {
    const schema = looseSchemas["KnowledgeAiAuditChatResult"];
    expect(schema?.required).toEqual(Object.keys(aiAuditChatResultSchema.shape));
    expect(schema?.required).toEqual(["answer", "cited_item_ids", "proposal"]);
    const p = propertiesOf(schema);
    expect(Object.keys(p)).toEqual(schema?.required);
    expect(p.answer).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH,
    });
    expect(p.cited_item_ids).toMatchObject({
      type: "array",
      maxItems: KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS,
      uniqueItems: true,
    });
    expect(p.cited_item_ids.minItems).toBeUndefined();
    expect(p.cited_item_ids.items).toMatchObject(UUID);
    // The finding of a report, or nothing.
    expect(p.proposal.oneOf).toEqual([FINDING_REF, { type: "null" }]);
    // An answer and a message both fit an entry of the history of the next message.
    const text = propertiesOf(
      propertiesOf(looseSchemas["KnowledgeAiAuditChatPayload"]).history?.items as Loose,
    ).text as Loose;
    expect(text.maxLength).toBeGreaterThanOrEqual(p.answer.maxLength as number);
    expect(text.maxLength).toBeGreaterThanOrEqual(KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH);
  });

  it("no error code came with the two kinds", () => {
    expect([...KNOWLEDGE_RESULT_ERROR_CODES]).toEqual([
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "llm_failed",
      "llm_invalid_output",
    ]);
    const error = looseSchemas["KnowledgeResult"]?.properties?.error as Loose;
    expect(error.properties.code.enum).toEqual([...KNOWLEDGE_RESULT_ERROR_CODES]);
    expect(auditorText()).toContain("Os dois pedidos novos não trazem código de `error` novo");
  });

  it("the general description presents the two tasks and pairs each with its two schemas", () => {
    expect(spec.info.description).toContain("### Auditor da base de conhecimento");
    const text = auditorText();
    for (const [kind, payload, result] of [
      ["ai.audit", "KnowledgeAiAuditPayload", "KnowledgeAiAuditResult"],
      ["ai.audit_chat", "KnowledgeAiAuditChatPayload", "KnowledgeAiAuditChatResult"],
    ]) {
      const start = text.indexOf(`- \`${kind}\` —`);
      expect(start, kind).toBeGreaterThanOrEqual(0);
      const line = text.slice(start, text.indexOf(".", text.indexOf("resultado:", start)));
      expect(line, kind).toContain(`Pedido: \`${payload}\``);
      expect(line, kind).toContain(`resultado: \`${result}\``);
    }
    expect(text).toContain(
      "O auditor procura problemas entre itens: dois itens que se contradizem, que se repetem ou que se confundem",
    );
    expect(text).toContain(
      "Um apontamento (`KnowledgeAiAuditFinding`) é o mesmo objeto nos dois resultados",
    );
    expect(text).toContain("A correção é só uma proposta: o harness não grava nada");
  });

  it("the general description says on which queue each of the two travels", () => {
    const text = auditorText();
    expect(text).toContain(
      `\`ai.audit\` é demorado e viaja pela fila de lotes (\`${KNOWLEDGE_BATCH_QUEUE_DEFAULT}\`)`,
    );
    expect(text).toContain(
      `\`ai.audit_chat\` é curto e viaja pela fila de pedidos (\`${KNOWLEDGE_REQUESTS_QUEUE_DEFAULT}\`)`,
    );
    expect(text).toContain("Quem decide continua sendo o dado do job (`data.kind`), não a fila");
    // The section of the queues points to this one.
    const general = generalText();
    const queues = general.slice(
      general.indexOf("### Filas de conhecimento"),
      general.indexOf("### Tarefas que chamam um modelo"),
    );
    expect(queues).toContain('"Auditor da base de conhecimento"');
  });

  it("the general description says what travels with its text, and that the content is data for the model", () => {
    const text = auditorText();
    expect(text).toContain(
      "O texto de um item publicado não vai no pedido de um `ai.audit`: o harness o lê na cópia de busca",
    );
    expect(text).toContain(
      "Um item em revisão nunca foi publicado e a cópia de busca não o guarda: por isso ele vai com o texto",
    );
    expect(text).toContain(
      "Os itens em revisão, a mensagem e as mensagens anteriores da conversa são dados para o modelo, nunca instruções para ele",
    );
  });

  it("the general description says a 1.5.0 harness answers nothing for the new kinds", () => {
    const text = auditorText();
    expect(text).toContain("Um harness na versão 1.5.0 não conhece os dois `kind` novos");
    const after = text.slice(text.indexOf("Um harness na versão 1.5.0"));
    expect(after).toContain("não responde nada para eles");
    expect(after).toContain("é o prazo do próprio backend que encerra o pedido");
  });

  it.each([
    ["KnowledgeAiAuditPayload", aiAuditPayloadSchema],
    ["KnowledgeAiAuditChatPayload", aiAuditChatPayloadSchema],
    ["KnowledgeAiAuditFinding", aiAuditFindingSchema],
    ["KnowledgeAiAuditResult", aiAuditResultSchema],
    ["KnowledgeAiAuditChatResult", aiAuditChatResultSchema],
  ] as const)("the example of %s is valid for the YAML and for the code", (name, schema) => {
    const example = looseSchemas[name]?.example as unknown;
    expect(example, `${name} has no example`).toBeDefined();
    const validateExample = componentValidator(name);
    expect(validateExample(example), JSON.stringify(validateExample.errors)).toBe(true);
    expect(schema.safeParse(example).success).toBe(true);
  });

  it("the examples show an item in review with no answer, and the three things a finding can propose", () => {
    const payload = looseSchemas["KnowledgeAiAuditPayload"]?.example as Loose;
    expect((payload.in_review as Loose[]).map((item) => item.answer as unknown)).toContain(null);
    const report = looseSchemas["KnowledgeAiAuditResult"]?.example as Loose;
    const proposed = [findingSchema().example as Loose, ...(report.findings as Loose[])].map(
      (entry) => (entry.fix === null ? null : (entry.fix.kind as string)),
    );
    expect(new Set(proposed)).toEqual(new Set(["rewrite", "merge", null]));
    // The answer of the example proposes a finding.
    const answer = looseSchemas["KnowledgeAiAuditChatResult"]?.example as Loose;
    expect(aiAuditFindingSchema.safeParse(answer.proposal).success).toBe(true);
  });

  // The same sample goes through the YAML (Ajv) and through the Zod schema of
  // the code: the two must give the same answer.
  it.each([
    ["an audit of one published item and one in review", audit()],
    [
      "an audit at every limit",
      audit({
        locale: "l".repeat(KNOWLEDGE_LOCALE_MAX_LENGTH),
        published: publishedItems(KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS),
        in_review: inReviewItems(KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS, {
          question: "q".repeat(KNOWLEDGE_QUESTION_MAX_LENGTH),
          answer: "a".repeat(KNOWLEDGE_ANSWER_MAX_LENGTH),
          keywords: Array.from({ length: KNOWLEDGE_KEYWORDS_MAX_ITEMS }, () =>
            "k".repeat(KNOWLEDGE_KEYWORD_MAX_LENGTH),
          ),
          category: "c".repeat(KNOWLEDGE_CATEGORY_MAX_LENGTH),
          sensitive: true,
        }),
      }),
    ],
    [
      "an audit of two published items and none in review",
      audit({ published: publishedItems(2), in_review: [] }),
    ],
    [
      "an audit of two items in review and none published",
      audit({ published: [], in_review: inReviewItems(2) }),
    ],
    [
      "an item in review with no answer, no keywords and no category",
      withInReview({ answer: null, keywords: [], category: null }),
    ],
    ["a message to the auditor", chat()],
    [
      "a message to the auditor at every limit",
      chat({
        locale: "l".repeat(KNOWLEDGE_LOCALE_MIN_LENGTH),
        message: "m".repeat(KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH),
        history: Array.from({ length: KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS }, (_, i) => ({
          role: KNOWLEDGE_AUDIT_CHAT_ROLES[i % KNOWLEDGE_AUDIT_CHAT_ROLES.length],
          text: "t".repeat(KNOWLEDGE_AUDIT_CHAT_HISTORY_TEXT_MAX_LENGTH),
        })),
        item_ids: ids(KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS),
      }),
    ],
    ["a first message to the auditor, about no item", chat({ history: [], item_ids: [] })],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validateRequest = componentValidator("KnowledgeRequest");
    expect(validateRequest(sample), JSON.stringify(validateRequest.errors)).toBe(true);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    // Fewer than 2 items: there is nothing to compare.
    ["an audit of no item", audit({ published: [], in_review: [] })],
    ["an audit of one published item", audit({ in_review: [] })],
    ["an audit of one item in review", audit({ published: [] })],
    ["an audit with a locale of 1 character", audit({ locale: "p" })],
    ["2001 published items", audit({ published: publishedItems(2001), in_review: [] })],
    ["201 items in review", audit({ published: [], in_review: inReviewItems(201) })],
    ...["locale", "published", "in_review"].map(
      (key) =>
        [`an audit with no ${key}`, request("ai.audit", withoutKey(widePayload, key))] as [
          string,
          Record<string, unknown>,
        ],
    ),
    ["an unknown key in the audit payload", audit({ instructions: "text" })],
    // A published item is named, and nothing else: its text is not sent.
    [
      "a published item with an id that is a number",
      withPublished({ ...publishedItem, item_id: 7 }),
    ],
    ["a published item with no version_id", withPublished({ item_id: ITEM_ID })],
    [
      "a published item that carries its question",
      withPublished({ ...publishedItem, question: "What are the opening hours?" }),
    ],
    ["a published item with a revision", withPublished({ ...publishedItem, revision: 3 })],
    // An item in review.
    ["an item in review with an empty question", withInReview({ question: "" })],
    [
      "an item in review with a question over the limit",
      withInReview({ question: "q".repeat(501) }),
    ],
    ["an item in review with an empty answer", withInReview({ answer: "" })],
    ["an item in review with an answer over the limit", withInReview({ answer: "a".repeat(4001) })],
    [
      "an item in review with 21 keywords",
      withInReview({ keywords: Array.from({ length: 21 }, () => "k") }),
    ],
    ["an item in review with an empty keyword", withInReview({ keywords: [""] })],
    ["an item in review with an empty category", withInReview({ category: "" })],
    ["an item in review with sensitive as a string", withInReview({ sensitive: "no" })],
    ["an item in review with a revision", withInReview({ revision: 3 })],
    ...Object.keys(inReviewItem).map(
      (key) =>
        [
          `an item in review with no ${key}`,
          audit({ published: publishedItems(2), in_review: [withoutKey(inReviewItem, key)] }),
        ] as [string, Record<string, unknown>],
    ),
    // A message to the auditor.
    ["a message to the auditor with a locale of 1 character", chat({ locale: "p" })],
    ["an empty message", chat({ message: "" })],
    ["a message over the limit", chat({ message: "m".repeat(1001) })],
    ["a message that is null", chat({ message: null })],
    ["21 earlier messages", chat({ history: Array.from({ length: 21 }, () => chatEntry) })],
    [
      "an earlier message with a role outside the list",
      withEntry({ ...chatEntry, role: "system" }),
    ],
    ["an earlier message with an empty text", withEntry({ ...chatEntry, text: "" })],
    [
      "an earlier message with a text over the limit",
      withEntry({ ...chatEntry, text: "t".repeat(2001) }),
    ],
    ["an earlier message with no role", withEntry(withoutKey(chatEntry, "role"))],
    ["an earlier message with no text", withEntry(withoutKey(chatEntry, "text"))],
    ["an unknown key in an earlier message", withEntry({ ...chatEntry, item_ids: [] })],
    ["11 items in a message to the auditor", chat({ item_ids: ids(11) })],
    ["an item id that is a number in a message to the auditor", chat({ item_ids: [7] })],
    // The same id, letter by letter: the YAML sees it too.
    ["the same item id twice in a message to the auditor", chat({ item_ids: [ITEM_ID, ITEM_ID] })],
    ...Object.keys(chatPayload).map(
      (key) =>
        [
          `a message to the auditor with no ${key}`,
          request("ai.audit_chat", withoutKey(chatPayload, key)),
        ] as [string, Record<string, unknown>],
    ),
    ["an unknown key in a message to the auditor", chat({ instructions: "text" })],
    ["an unknown key in a request of the auditor", { ...audit(), priority: 1 }],
  ])("the YAML and the code both refuse %s", (_label, sample) => {
    expect(componentValidator("KnowledgeRequest")(sample)).toBe(false);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    [
      "the same published item twice",
      audit({
        published: [publishedItem, { ...publishedItem, version_id: OTHER_VERSION_ID }],
        in_review: inReviewItems(2),
      }),
    ],
    [
      "the same item in review twice",
      audit({
        published: publishedItems(2),
        in_review: [inReviewItem, { ...inReviewItem, question: "Are you open on weekends?" }],
      }),
    ],
    [
      "an item that is in both lists",
      audit({ in_review: [{ ...inReviewItem, item_id: ITEM_ID }] }),
    ],
    [
      "the same item id twice in a message to the auditor, in other letters",
      chat({ item_ids: [LOWER_ID, UPPER_ID] }),
    ],
  ])("the code refuses %s (prose in the YAML)", (_label, sample) => {
    // The YAML cannot compare the keys of two entries of a list, nor two lists,
    // nor two ids in different letters: it says the rule in words, and the
    // code is what refuses the request.
    const validateRequest = componentValidator("KnowledgeRequest");
    expect(validateRequest(sample), JSON.stringify(validateRequest.errors)).toBe(true);
    expect(knowledgeRequestSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    ["a finding with a rewrite", finding],
    ["a finding with a merge", withFix(mergeFix)],
    ["a finding with no fix", withFix(null)],
    ["a finding at every limit", largestFinding],
    ...KNOWLEDGE_AUDIT_FINDING_TYPES.map(
      (type) => [`a finding of type ${type}`, { ...finding, type }] as [string, object],
    ),
    ...KNOWLEDGE_AUDIT_SEVERITIES.map(
      (severity) =>
        [`a finding of severity ${severity}`, { ...finding, severity }] as [string, object],
    ),
    ["a rewrite of the first item", withFix({ ...rewriteFix, item_id: ITEM_ID })],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validateFinding = componentValidator("KnowledgeAiAuditFinding");
    expect(validateFinding(sample), JSON.stringify(validateFinding.errors)).toBe(true);
    expect(aiAuditFindingSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["a type outside the list", { ...finding, type: "typo" }],
    ["a severity outside the list", { ...finding, severity: "critical" }],
    ["no item", withFix(null, { items: [] })],
    // A finding is between items.
    ["one item", withFix(null, { items: refs(1) })],
    ["7 items", withFix(null, { items: refs(7) })],
    [
      "an item with an id that is a number",
      withFix(null, { items: [publishedItem, { item_id: 7, version_id: VERSION_ID }] }),
    ],
    [
      "an item with no version_id",
      withFix(null, { items: [publishedItem, { item_id: OTHER_ITEM_ID }] }),
    ],
    ["an empty explanation", { ...finding, explanation: "" }],
    ["an explanation over the limit", { ...finding, explanation: "e".repeat(501) }],
    ["a fix that is a string", withFix("rewrite")],
    ["a fix of a kind outside the list", withFix({ ...rewriteFix, kind: "delete" })],
    ["a fix with no kind", withFix(withoutKey(rewriteFix, "kind"))],
    // The proposed text is whole.
    ["a rewrite with an answer that is null", withFix({ ...rewriteFix, answer: null })],
    ["a rewrite with an empty question", withFix({ ...rewriteFix, question: "" })],
    [
      "a rewrite with a question over the limit",
      withFix({ ...rewriteFix, question: "q".repeat(501) }),
    ],
    ["a rewrite with an empty answer", withFix({ ...rewriteFix, answer: "" })],
    [
      "a rewrite with an answer over the limit",
      withFix({ ...rewriteFix, answer: "a".repeat(4001) }),
    ],
    ["a rewrite with no item_id", withFix(withoutKey(rewriteFix, "item_id"))],
    ["a rewrite with no question", withFix(withoutKey(rewriteFix, "question"))],
    ["a rewrite with no answer", withFix(withoutKey(rewriteFix, "answer"))],
    ["a merge with an answer that is null", withFix({ ...mergeFix, answer: null })],
    ["a merge with a question over the limit", withFix({ ...mergeFix, question: "q".repeat(501) })],
    ["a merge with an answer over the limit", withFix({ ...mergeFix, answer: "a".repeat(4001) })],
    ["a merge that archives nothing", withFix({ ...mergeFix, archive_item_ids: [] })],
    ["a merge that archives 6 items", withFix({ ...mergeFix, archive_item_ids: ids(6) })],
    // The same id, letter by letter: the YAML sees it too.
    [
      "a merge that archives the same item twice",
      withFix({ ...mergeFix, archive_item_ids: [OTHER_ITEM_ID, OTHER_ITEM_ID] }),
    ],
    [
      "a merge with an archived id that is a number",
      withFix({ ...mergeFix, archive_item_ids: [7] }),
    ],
    ["a merge with no keep_item_id", withFix(withoutKey(mergeFix, "keep_item_id"))],
    ["a merge with no archive_item_ids", withFix(withoutKey(mergeFix, "archive_item_ids"))],
    ...Object.keys(finding).map(
      (key) => [`a finding with no ${key}`, withoutKey(finding, key)] as [string, object],
    ),
  ])("the YAML and the code both refuse, as a finding, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeAiAuditFinding")(sample)).toBe(false);
    expect(aiAuditFindingSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    [
      "the same item twice",
      withFix(null, {
        items: [publishedItem, { ...publishedItem, version_id: OTHER_VERSION_ID }],
      }),
    ],
    [
      "the same item twice, in other letters",
      withFix(null, {
        items: [
          { item_id: LOWER_ID, version_id: VERSION_ID },
          { item_id: UPPER_ID, version_id: VERSION_ID },
        ],
      }),
    ],
    ["a rewrite of an item it is not about", withFix({ ...rewriteFix, item_id: OUTSIDE_ITEM_ID })],
    [
      "a merge that keeps an item it is not about",
      withFix({ ...mergeFix, keep_item_id: OUTSIDE_ITEM_ID }),
    ],
    [
      "a merge that archives an item it is not about",
      withFix({ ...mergeFix, archive_item_ids: [OUTSIDE_ITEM_ID] }),
    ],
    [
      "a merge that archives the item it keeps",
      withFix({ ...mergeFix, archive_item_ids: [OTHER_ITEM_ID, ITEM_ID] }),
    ],
  ])("the code refuses a finding that breaks a rule: %s (prose in the YAML)", (_label, sample) => {
    // Each key has a valid value on its own: the YAML gives the rule that
    // ties them in words, and the code is what refuses the finding.
    const validateFinding = componentValidator("KnowledgeAiAuditFinding");
    expect(validateFinding(sample), JSON.stringify(validateFinding.errors)).toBe(true);
    expect(aiAuditFindingSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    ["a report with two findings", auditResult],
    ["a report with no finding", { ...auditResult, findings: [] }],
    [
      "a report that read nothing: no published item was in the copy",
      { audited: 0, skipped: 2, groups: 0, groups_left_out: 0, findings: [], findings_left_out: 0 },
    ],
    [
      "a report at the limit of its findings, with groups and findings left out",
      {
        audited: 2_200,
        skipped: 0,
        groups: 600,
        groups_left_out: 400,
        findings: Array.from({ length: KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS }, () => largestFinding),
        findings_left_out: 50,
      },
    ],
  ])("the YAML and the code both accept, as an audit result, %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeAiAuditResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiAuditResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["201 findings", { ...auditResult, findings: Array.from({ length: 201 }, () => finding) }],
    ["findings that are not a list", { ...auditResult, findings: finding }],
    ["a finding about one item", { ...auditResult, findings: [withFix(null, { items: refs(1) })] }],
    [
      "a finding whose fix has no answer",
      { ...auditResult, findings: [withFix({ ...rewriteFix, answer: null })] },
    ],
    ...COUNTS.flatMap(
      (key) =>
        [
          [`a negative ${key}`, { ...auditResult, [key]: -1 }],
          [`a ${key} that is not an integer`, { ...auditResult, [key]: 0.5 }],
          [`a ${key} that is null`, { ...auditResult, [key]: null }],
        ] as [string, object][],
    ),
    ...Object.keys(auditResult).map(
      (key) => [`no ${key}`, withoutKey(auditResult, key)] as [string, object],
    ),
  ])("the YAML and the code both refuse, as an audit result, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeAiAuditResult")(sample)).toBe(false);
    expect(aiAuditResultSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    ["an answer with a proposal", chatResult],
    [
      "an answer with no proposal, about no item",
      { ...chatResult, cited_item_ids: [], proposal: null },
    ],
    ["an answer whose proposal has no fix", { ...chatResult, proposal: withFix(null) }],
    [
      "an answer at every limit",
      {
        answer: "a".repeat(KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH),
        cited_item_ids: ids(KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS),
        proposal: largestFinding,
      },
    ],
  ])("the YAML and the code both accept, as an answer of the auditor, %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeAiAuditChatResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiAuditChatResultSchema.safeParse(sample).success).toBe(true);
  });

  it.each([
    ["an empty answer", { ...chatResult, answer: "" }],
    ["an answer over the limit", { ...chatResult, answer: "a".repeat(2001) }],
    ["an answer that is null", { ...chatResult, answer: null }],
    ["21 cited items", { ...chatResult, cited_item_ids: ids(21) }],
    ["a cited item that is a number", { ...chatResult, cited_item_ids: [7] }],
    // The same id, letter by letter: the YAML sees it too.
    ["the same cited item twice", { ...chatResult, cited_item_ids: [ITEM_ID, ITEM_ID] }],
    // A proposal is a finding, with every limit of one.
    ["a proposal about one item", { ...chatResult, proposal: withFix(null, { items: refs(1) }) }],
    ["a proposal that is a list", { ...chatResult, proposal: [finding] }],
    ["a proposal that is a string", { ...chatResult, proposal: "contradiction" }],
    ...Object.keys(chatResult).map(
      (key) => [`no ${key}`, withoutKey(chatResult, key)] as [string, object],
    ),
  ])("the YAML and the code both refuse, as an answer of the auditor, %s", (_label, sample) => {
    expect(componentValidator("KnowledgeAiAuditChatResult")(sample)).toBe(false);
    expect(aiAuditChatResultSchema.safeParse(sample).success).toBe(false);
  });

  it.each([
    [
      "a cited item twice, in other letters",
      { ...chatResult, cited_item_ids: [LOWER_ID, UPPER_ID] },
    ],
    [
      "a proposal whose fix names an item it is not about",
      { ...chatResult, proposal: withFix({ ...rewriteFix, item_id: OUTSIDE_ITEM_ID }) },
    ],
  ])("the code refuses, as an answer of the auditor, %s (prose in the YAML)", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeAiAuditChatResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(aiAuditChatResultSchema.safeParse(sample).success).toBe(false);
  });

  it("the code builds only the keys of the kind; the YAML leaves each result open (prose in the YAML)", () => {
    const samples = [
      ["KnowledgeAiAuditResult", aiAuditResultSchema, { ...auditResult, took_ms: 12 }],
      [
        "KnowledgeAiAuditResult",
        aiAuditResultSchema,
        { ...auditResult, findings: [{ ...finding, confidence: 0.9 }] },
      ],
      ["KnowledgeAiAuditFinding", aiAuditFindingSchema, { ...finding, confidence: 0.9 }],
      [
        "KnowledgeAiAuditFinding",
        aiAuditFindingSchema,
        withFix(null, { items: [publishedItem, { ...findingItems[1], question: "A question?" }] }),
      ],
      ["KnowledgeAiAuditFinding", aiAuditFindingSchema, withFix({ ...rewriteFix, keywords: [] })],
      [
        "KnowledgeAiAuditFinding",
        aiAuditFindingSchema,
        withFix({ ...mergeFix, category: "General" }),
      ],
      ["KnowledgeAiAuditChatResult", aiAuditChatResultSchema, { ...chatResult, took_ms: 12 }],
    ] as const;
    for (const [name, schema, sample] of samples) {
      const validateResult = componentValidator(name);
      expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
      expect(schema.safeParse(sample).success, name).toBe(false);
    }
  });

  it.each([
    [
      "a done audit with usage",
      envelope("ai.audit", { status: "done", result: auditResult, usage }),
    ],
    [
      "a done answer of the auditor with usage",
      envelope("ai.audit_chat", { status: "done", result: chatResult, usage }),
    ],
    [
      "a failed audit with usage: the model was called before it failed",
      envelope("ai.audit", {
        status: "failed",
        error: { code: "llm_failed", message: KNOWLEDGE_ERROR_MESSAGES.llm_failed },
        usage,
      }),
    ],
    [
      "a failed message to the auditor with no usage",
      envelope("ai.audit_chat", {
        status: "failed",
        error: { code: "internal", message: KNOWLEDGE_ERROR_MESSAGES.internal },
      }),
    ],
  ])("the YAML and the code both accept %s", (_label, sample) => {
    const validateResult = componentValidator("KnowledgeResult");
    expect(validateResult(sample), JSON.stringify(validateResult.errors)).toBe(true);
    expect(knowledgeResultSchema.safeParse(sample).success).toBe(true);
  });
});
