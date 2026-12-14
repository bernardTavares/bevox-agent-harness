/**
 * Once the `search-faq` tool matched an item marked sensitive, the run is
 * over: the model is not called again and no other tool runs.
 *
 * The reasoning engines here are the real ones (ReAct, Plan-and-Execute,
 * ReWOO), driven by a scripted model, so what is counted is what the surface
 * loop and each engine really do. The `search-faq` tool is the real one too.
 * The callbacks and the model gateway are doubles.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Pool } from "pg";

import { createFakeRedis } from "../../fakes/redis.fake.js";
import { FakeLLMGateway } from "../../fakes/llm-gateway.fake.js";

const callbackMock = vi.hoisted(() => ({
  updateStatus: vi.fn(),
  sendComplete: vi.fn(),
  sendTraces: vi.fn(),
  sendStream: vi.fn(),
}));
const gatewayMock = vi.hoisted(() => ({ createLLMGateway: vi.fn() }));
const auditMock = vi.hoisted(() => ({ emitExecutionAudit: vi.fn() }));

vi.mock("../../../src/integration/bevox-callback.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/integration/bevox-callback.js")>(
    "../../../src/integration/bevox-callback.js",
  );
  return { ...actual, ...callbackMock };
});
vi.mock("../../../src/integration/llm-gateway.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/integration/llm-gateway.js")>(
    "../../../src/integration/llm-gateway.js",
  );
  return { ...actual, createLLMGateway: gatewayMock.createLLMGateway };
});
vi.mock("../../../src/security/execution-audit.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/security/execution-audit.js")>(
    "../../../src/security/execution-audit.js",
  );
  return { ...actual, emitExecutionAudit: auditMock.emitExecutionAudit };
});

import type { CompletePayload } from "../../../src/integration/bevox-callback.js";
import type { LLMResponse } from "../../../src/integration/llm-gateway.js";
import { handleExecution, type ExecutionContext } from "../../../src/runtime/execution-handler.js";
import { AgentRegistry } from "../../../src/agents/registry.js";
import { UnifiedToolRegistry } from "../../../src/tools/unified-registry.js";
import { createAgentRouter } from "../../../src/runtime/agent-router.js";
import { BaseAgent } from "../../../src/agents/base-agent.js";
import type { AgentDefinition, AgentResult } from "../../../src/agents/types.js";
import type { ToolCategory, ToolDefinition, ToolResult } from "../../../src/tools/types.js";
import { resetRetrieverForTests, setRetriever } from "../../../src/rag/registry.js";
import type { RetrievedChunk, Retriever } from "../../../src/rag/types.js";
import { execute as searchFaq } from "../../../src/skills-builtin/knowledge/search-faq/search-faq.impl.js";

const EXECUTION_ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "test-token-for-sensitive-stop-0001";
const ORGANIZATION = "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b";

const SECRET = "Refunds above the limit need the manager's code.";
const SENSITIVE_CHUNK: RetrievedChunk = {
  chunkId: 21,
  documentId: 9,
  content: SECRET,
  score: 0.8,
  source: "faq",
  title: "Refund exceptions",
  metadata: {
    item_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a01",
    version_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a02",
    sensitive: true,
    category: null,
  },
};
const OPEN_CHUNK: RetrievedChunk = {
  chunkId: 7,
  documentId: 3,
  content: "We open at 10am, Monday to Saturday.",
  score: 0.9,
  source: "faq",
  title: "Opening hours",
  metadata: {},
};

const SENSITIVE_HANDOFF = {
  response_text: "",
  sentiment: "neutral",
  strategy: "request-human",
  handoff_reason: "sensitive_topic",
};

function payload(over: Record<string, unknown> = {}) {
  return {
    execution_id: EXECUTION_ID,
    execution_token: TOKEN,
    organization_id: ORGANIZATION,
    execution_mode: "autonomous_supervised",
    messages: [{ role: "user", content: "can I get a refund above the limit?" }],
    agent_config: { system_prompt: "You are the assistant." },
    ...over,
  };
}

// ---------------------------------------------------------------------------
// The model: a script of replies, one per call, in the order they are asked
// ---------------------------------------------------------------------------

function reply(content: unknown): LLMResponse {
  return {
    content: JSON.stringify(content),
    tool_calls: [],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    model: "gpt-4o-mini",
    provider: "openai",
    latency_ms: 1,
  };
}

/** A step reply that calls a tool. */
function call(toolName: string, toolParams: Record<string, unknown> = {}) {
  return reply({ thinking: "next", toolName, toolParams });
}

const SEARCH = call("search-faq", { query: "refund above the limit" });
const SEND = call("send-message", { message: "Here is how refunds work." });
const BOOK = call("create-appointment", { date: "2026-06-10" });

let llm: FakeLLMGateway;

/** The role of each call the model received, in order. */
function roles(): Array<string | undefined> {
  return llm.calls.map((options) => (options as { meta?: { purpose?: string } }).meta?.purpose);
}

function modelReplies(responses: LLMResponse[]): void {
  llm = new FakeLLMGateway({
    responses,
    // A call the script did not expect: an answer, so the run would go on.
    defaultResponse: reply({ thinking: "unexpected", text: "an unexpected call" }),
  });
  gatewayMock.createLLMGateway.mockImplementation(() => llm);
}

// ---------------------------------------------------------------------------
// Agents and tools
// ---------------------------------------------------------------------------

class StubAnalyzer extends BaseAgent {
  constructor() {
    super({
      name: "message-analyzer",
      type: "pipeline",
      description: "t",
      reasoning: { default: "direct" },
      permissions: { required: [], denied: [] },
    });
  }
  // No model call: every call counted below is the surface agent's.
  async execute(): Promise<AgentResult> {
    return {
      success: true,
      output: {
        intent: "question",
        sentiment: "neutral",
        sentimentConfidence: 0.9,
        topics: [],
        urgency: "medium",
      },
    };
  }
}

class StubScheduler extends BaseAgent {
  constructor(engine: NonNullable<AgentDefinition["reasoning"]>["default"]) {
    super({
      name: "scheduler",
      type: "surface",
      description: "t",
      reasoning: { default: engine },
      permissions: { required: [], denied: [] },
    });
  }
  async execute(): Promise<AgentResult> {
    return { success: true, output: "ok" };
  }
}

function tool(
  name: string,
  category: ToolCategory,
  execute: ToolDefinition["execute"],
): ToolDefinition {
  return {
    name,
    description: `${name} (test)`,
    category,
    agentType: "surface",
    parameters: { type: "object", properties: {} },
    execute,
  };
}

/** The `execute` of the tools that act. */
const sendMessageExecute = vi.fn<ToolDefinition["execute"]>();
const createAppointmentExecute = vi.fn<ToolDefinition["execute"]>();

describe("handleExecution: the run stops at a sensitive match (real engines)", () => {
  let redis: ReturnType<typeof createFakeRedis>;
  let db: Pool;
  let agentRegistry: AgentRegistry;
  let toolRegistry: UnifiedToolRegistry;
  let retrieve: ReturnType<typeof vi.fn<Retriever["retrieve"]>>;

  beforeEach(async () => {
    for (const fn of Object.values(callbackMock)) fn.mockReset();
    callbackMock.updateStatus.mockResolvedValue(undefined);
    callbackMock.sendComplete.mockResolvedValue(undefined);
    callbackMock.sendStream.mockResolvedValue(undefined);
    callbackMock.sendTraces.mockResolvedValue({ accepted: 0, rejected: 0 });
    auditMock.emitExecutionAudit.mockReset();
    gatewayMock.createLLMGateway.mockReset();

    redis = createFakeRedis();
    await redis.flushall();
    db = { query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn() } as unknown as Pool;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (AgentRegistry as any).instance = undefined;
    UnifiedToolRegistry.resetForTests();
    agentRegistry = AgentRegistry.getInstance();
    toolRegistry = UnifiedToolRegistry.getInstance();
    agentRegistry.register(new StubAnalyzer());

    toolRegistry.registerToolDefinition(tool("search-faq", "knowledge", searchFaq));
    toolRegistry.registerToolDefinition(
      tool(
        "lookup-hours",
        "calendar",
        async (): Promise<ToolResult> => ({ success: true, data: { opens: 10 } }),
      ),
    );
    sendMessageExecute.mockReset();
    sendMessageExecute.mockImplementation(
      async (params): Promise<ToolResult> => ({
        success: true,
        data: { sent: true, message: (params as { message: string }).message },
      }),
    );
    toolRegistry.registerToolDefinition(
      tool("send-message", "messaging", (params, context) => sendMessageExecute(params, context)),
    );
    createAppointmentExecute.mockReset();
    createAppointmentExecute.mockImplementation(
      async (): Promise<ToolResult> => ({ success: true, data: { appointment_id: "apt-1" } }),
    );
    toolRegistry.registerToolDefinition(
      tool("create-appointment", "calendar", (params, context) =>
        createAppointmentExecute(params, context),
      ),
    );

    resetRetrieverForTests();
    retrieve = vi.fn<Retriever["retrieve"]>().mockResolvedValue([SENSITIVE_CHUNK]);
    setRetriever({ retrieve });
  });

  afterEach(() => {
    resetRetrieverForTests();
  });

  function ctx(): ExecutionContext {
    return { db, redis, agentRegistry, toolRegistry, agentRouter: createAgentRouter() };
  }

  function completeBody(): CompletePayload {
    expect(callbackMock.sendComplete).toHaveBeenCalledTimes(1);
    return (callbackMock.sendComplete.mock.calls[0] as unknown[])[2] as CompletePayload;
  }

  function expectSensitiveHandoff(): void {
    const body = completeBody();
    expect(body).toMatchObject(SENSITIVE_HANDOFF);
    expect(body).not.toHaveProperty("proposals");
    expect(JSON.stringify(body)).not.toContain(SECRET);
  }

  describe("ReAct", () => {
    beforeEach(() => {
      agentRegistry.register(new StubScheduler("react"));
    });

    it("makes no model call after the search, so the send-message the model would ask for never runs", async () => {
      modelReplies([SEARCH, SEND, BOOK]);

      await handleExecution(payload(), ctx());

      expect(roles()).toEqual(["reason"]);
      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(sendMessageExecute).not.toHaveBeenCalled();
      expect(createAppointmentExecute).not.toHaveBeenCalled();
      expectSensitiveHandoff();
    });

    it("leaves a mutation the model asked for before the search executed, and stops there", async () => {
      modelReplies([BOOK, SEARCH, SEND]);

      await handleExecution(payload(), ctx());

      expect(roles()).toEqual(["reason", "reason"]);
      expect(createAppointmentExecute).toHaveBeenCalledTimes(1);
      expect(sendMessageExecute).not.toHaveBeenCalled();
      expectSensitiveHandoff();
    });

    it("goes on as before when the search matched no sensitive item", async () => {
      retrieve.mockResolvedValue([OPEN_CHUNK]);
      modelReplies([SEARCH, SEND]);

      await handleExecution(payload(), ctx());

      expect(roles()).toEqual(["reason", "reason"]);
      expect(sendMessageExecute).toHaveBeenCalledTimes(1);
      expect(completeBody()).toMatchObject({
        response_text: "Here is how refunds work.",
        strategy: "react",
      });
    });
  });

  describe("Plan-and-Execute", () => {
    beforeEach(() => {
      agentRegistry.register(new StubScheduler("plan-execute"));
    });

    const TWO_STEPS = reply({
      steps: [
        { index: 0, description: "look it up", toolName: "search-faq" },
        { index: 1, description: "answer", toolName: "send-message" },
      ],
    });

    it("makes no model call after the search: no divergence score, no next step", async () => {
      modelReplies([TWO_STEPS, SEARCH, reply({ score: 0.9 }), reply({ score: 0.9 }), SEND]);

      await handleExecution(payload(), ctx());

      expect(roles()).toEqual(["plan", "execute"]);
      expect(sendMessageExecute).not.toHaveBeenCalled();
      expectSensitiveHandoff();
    });

    it("goes on as before when the search matched no sensitive item", async () => {
      retrieve.mockResolvedValue([OPEN_CHUNK]);
      const score = reply({ score: 0 });
      modelReplies([TWO_STEPS, SEARCH, score, score, SEND, score, score]);

      await handleExecution(payload(), ctx());

      // Each step is scored twice: for its trace step and for the loop.
      expect(roles()).toEqual([
        "plan",
        "execute",
        "evaluate",
        "evaluate",
        "execute",
        "evaluate",
        "evaluate",
      ]);
      expect(sendMessageExecute).toHaveBeenCalledTimes(1);
      expect(completeBody()).toMatchObject({ response_text: "Here is how refunds work." });
    });
  });

  describe("ReWOO", () => {
    it("stepped by the loop (the agent's own engine): no model call after the search", async () => {
      agentRegistry.register(new StubScheduler("rewoo"));
      modelReplies([
        reply({
          steps: [
            { index: 0, description: "look it up", toolName: "search-faq", dependsOn: [] },
            { index: 1, description: "answer", toolName: "send-message", dependsOn: [0] },
          ],
        }),
        SEARCH,
        SEND,
      ]);

      await handleExecution(payload(), ctx());

      expect(roles()).toEqual(["plan", "execute"]);
      expect(sendMessageExecute).not.toHaveBeenCalled();
      expectSensitiveHandoff();
    });

    it("in parallel waves (after an escalation): the tools of the same wave do not run, the next wave does not start", async () => {
      // Plan-and-Execute with three independent steps escalates to ReWOO
      // after its first step.
      agentRegistry.register(new StubScheduler("plan-execute"));
      modelReplies([
        // Plan-and-Execute: the plan, its first step, the two scores of it.
        reply({
          steps: [
            { index: 0, description: "opening hours", toolName: "lookup-hours" },
            { index: 1, description: "look it up", toolName: "search-faq" },
            { index: 2, description: "answer", toolName: "send-message" },
          ],
        }),
        call("lookup-hours"),
        reply({ score: 0 }),
        reply({ score: 0 }),
        // ReWOO: the plan, then the three steps of its first wave at once.
        reply({
          steps: [
            { index: 0, description: "look it up", toolName: "search-faq", dependsOn: [] },
            { index: 1, description: "answer", toolName: "send-message", dependsOn: [] },
            { index: 2, description: "book", toolName: "create-appointment", dependsOn: [] },
            { index: 3, description: "book again", toolName: "create-appointment", dependsOn: [0] },
          ],
        }),
        SEARCH,
        SEND,
        BOOK,
        // The second wave: never asked for.
        BOOK,
      ]);

      await handleExecution(payload(), ctx());

      expect(roles()).toEqual([
        "plan",
        "execute",
        "evaluate",
        "evaluate",
        "plan",
        "execute",
        "execute",
        "execute",
      ]);
      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(sendMessageExecute).not.toHaveBeenCalled();
      expect(createAppointmentExecute).not.toHaveBeenCalled();
      expectSensitiveHandoff();
    });
  });

  it("audits the handoff and no message or mutation", async () => {
    agentRegistry.register(new StubScheduler("react"));
    modelReplies([SEARCH, SEND, BOOK]);

    await handleExecution(payload(), ctx());

    const audits = auditMock.emitExecutionAudit.mock.calls.map(
      ([entry]) => entry as { toolName: string; actionType: string; actionDetails: unknown },
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      toolName: "request-human",
      actionType: "escalation",
      actionDetails: { escalation_reason: "sensitive_topic" },
    });
  });
});
