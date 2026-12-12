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
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_CATEGORY_MAX_LENGTH,
  KNOWLEDGE_ERROR_MESSAGE_MAX_LENGTH,
  KNOWLEDGE_ERROR_MESSAGES,
  KNOWLEDGE_KEYWORD_MAX_LENGTH,
  KNOWLEDGE_KEYWORDS_MAX_ITEMS,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS,
  KNOWLEDGE_REQUEST_KINDS,
  KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
  KNOWLEDGE_RESULT_ERROR_CODES,
  KNOWLEDGE_RESULT_STATUSES,
  KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
  KNOWLEDGE_REVISION_MIN,
  indexDeleteResultSchema,
  indexReconcileResultSchema,
  indexUpsertResultSchema,
  knowledgeRequestSchema,
  knowledgeResultSchema,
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
  it("the contract is at version 1.3.0", () => {
    expect(spec.info.version).toBe("1.3.0");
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

  it("KnowledgeRequest.payload is one of the three payloads, and the prose pairs each with its kind", () => {
    const payload = looseSchemas["KnowledgeRequest"]?.properties?.payload as Loose;
    expect(payload?.oneOf).toEqual([
      { $ref: "#/components/schemas/KnowledgeIndexUpsertPayload" },
      { $ref: "#/components/schemas/KnowledgeIndexDeletePayload" },
      { $ref: "#/components/schemas/KnowledgeIndexReconcilePayload" },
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
