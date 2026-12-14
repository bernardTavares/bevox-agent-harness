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
import { parseExecutionPayload } from "../../../src/runtime/execution-handler.js";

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
  it("the contract is at version 1.4.0", () => {
    expect(spec.info.version).toBe("1.4.0");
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

  it("KnowledgeRequest.payload is one of the six payloads, and the prose pairs each with its kind", () => {
    const payload = looseSchemas["KnowledgeRequest"]?.properties?.payload as Loose;
    // The three of 1.3.0, then the three of the kinds that call a model (1.4.0).
    expect(payload?.oneOf).toEqual([
      { $ref: "#/components/schemas/KnowledgeIndexUpsertPayload" },
      { $ref: "#/components/schemas/KnowledgeIndexDeletePayload" },
      { $ref: "#/components/schemas/KnowledgeIndexReconcilePayload" },
      { $ref: "#/components/schemas/KnowledgeAiSuggestAnswerPayload" },
      { $ref: "#/components/schemas/KnowledgeAiValidatePayload" },
      { $ref: "#/components/schemas/KnowledgeAiTriagePayload" },
    ]);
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

  it("the kinds are the three of 1.3.0 followed by the three that call a model", () => {
    expect([...KNOWLEDGE_INDEX_KINDS]).toEqual(["index.upsert", "index.delete", "index.reconcile"]);
    expect([...KNOWLEDGE_AI_KINDS]).toEqual(["ai.suggest_answer", "ai.validate", "ai.triage"]);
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
