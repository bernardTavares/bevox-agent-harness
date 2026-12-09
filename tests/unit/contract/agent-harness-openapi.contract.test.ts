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
 * The YAML is the source of truth: each assertion reads it first, then checks
 * the runtime against it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import * as Ajv2020Ns from "ajv/dist/2020.js";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INTENTS } from "../../../src/agents/intents.js";
import {
  buildCompletePayload,
  sendComplete,
  sendStream,
  sendTraces,
  updateStatus,
} from "../../../src/integration/bevox-callback.js";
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
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Schema> };
  "x-webhooks": Record<string, unknown>;
};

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
});

describe("contract: agent profiles (AgentConfig.agents / AgentConfig.routing, 1.1.0)", () => {
  // The profile schemas use keywords the local `Schema` type does not list.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = Record<string, any>;
  const schemas = spec.components.schemas as unknown as Record<string, Loose>;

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
  it("the contract is at version 1.2.0", () => {
    expect((spec as unknown as { info: { version: string } }).info.version).toBe("1.2.0");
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
  // Ajv ships as CJS; under ESM the constructor may sit on `.default`.
  type Validate = ((data: unknown) => boolean) & { errors?: unknown };
  type AjvCtor = new (opts?: Record<string, unknown>) => {
    compile: (schema: object) => Validate;
  };
  const Ajv2020 =
    (Ajv2020Ns as unknown as { default?: AjvCtor }).default ?? (Ajv2020Ns as unknown as AjvCtor);
  // `strict: false` tolerates the OpenAPI-only `example` keyword; formats such
  // as `date-time` are not checked (no ajv-formats in the dependencies).
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });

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
