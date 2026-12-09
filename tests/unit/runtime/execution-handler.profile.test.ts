import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Pool } from "pg";
import { createFakeRedis } from "../../fakes/redis.fake.js";
import { FakeLLMGateway } from "../../fakes/llm-gateway.fake.js";

const callbackMock = vi.hoisted(() => ({
  updateStatus: vi.fn().mockResolvedValue(undefined),
  sendComplete: vi.fn().mockResolvedValue(undefined),
  sendTraces: vi.fn().mockResolvedValue({ accepted: 0, rejected: 0 }),
  sendStream: vi.fn().mockResolvedValue(undefined),
  buildCompletePayload: (opts: {
    responseText: string;
    sentiment?: string;
    strategy?: string;
    usage?: { prompt_tokens: number; completion_tokens: number };
    proposals?: unknown[];
    handoffReason?: string;
  }) => ({
    response_text: opts.responseText,
    sentiment: opts.sentiment ?? "neutral",
    strategy: opts.strategy ?? "direct",
    usage: opts.usage ?? { prompt_tokens: 0, completion_tokens: 0 },
    ...(opts.proposals && opts.proposals.length > 0 ? { proposals: opts.proposals } : {}),
    ...(opts.handoffReason ? { handoff_reason: opts.handoffReason } : {}),
  }),
}));

const gatewayMock = vi.hoisted(() => ({
  createLLMGateway: vi.fn(),
}));

const routerMock = vi.hoisted(() => ({
  strategyRouter: { build: vi.fn() },
}));

const auditMock = vi.hoisted(() => ({
  emitExecutionAudit: vi.fn(),
}));

vi.mock("../../../src/integration/bevox-callback", () => callbackMock);
vi.mock("../../../src/security/execution-audit", async () => {
  const actual = await vi.importActual<typeof import("../../../src/security/execution-audit")>(
    "../../../src/security/execution-audit",
  );
  return { ...actual, emitExecutionAudit: auditMock.emitExecutionAudit };
});
vi.mock("../../../src/integration/llm-gateway", async () => {
  const actual = await vi.importActual<typeof import("../../../src/integration/llm-gateway")>(
    "../../../src/integration/llm-gateway",
  );
  return { ...actual, createLLMGateway: gatewayMock.createLLMGateway };
});
vi.mock("../../../src/reasoning/strategy-router", () => ({
  strategyRouter: routerMock.strategyRouter,
}));

import {
  handleExecution,
  UnprocessablePayloadError,
  type ExecutionContext,
} from "../../../src/runtime/execution-handler.js";
import { AgentRegistry } from "../../../src/agents/registry.js";
import { UnifiedToolRegistry } from "../../../src/tools/unified-registry.js";
import { createAgentRouter } from "../../../src/runtime/agent-router.js";
import { BaseAgent } from "../../../src/agents/base-agent.js";
import type { AgentDefinition, AgentResult } from "../../../src/agents/types.js";
import type { AgentExecutionContext } from "../../../src/agents/execution-context.js";
import type { ToolDefinition } from "../../../src/tools/types.js";
import { resetRetrieverForTests, setRetriever } from "../../../src/rag/registry.js";

class StubMessageAnalyzer extends BaseAgent {
  constructor(private readonly intent: string) {
    super({
      name: "message-analyzer",
      type: "pipeline",
      description: "t",
      reasoning: { default: "direct" },
      permissions: { required: [], denied: [] },
    });
  }
  async execute(_ctx: AgentExecutionContext): Promise<AgentResult> {
    return {
      success: true,
      output: {
        intent: this.intent,
        sentiment: "neutral",
        sentimentConfidence: 0.9,
        topics: [],
        urgency: "medium",
      },
    };
  }
}

class StubScheduler extends BaseAgent {
  constructor() {
    super({
      name: "scheduler",
      type: "surface",
      description: "t",
      reasoning: { default: "direct" },
      permissions: { required: [], denied: [] },
    });
  }
  async execute(_ctx: AgentExecutionContext): Promise<AgentResult> {
    return { success: true, output: "ok" };
  }
}

function tool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} (test)`,
    category: "knowledge",
    agentType: "surface",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { success: true as const, data: {} };
    },
  };
}

const VALID_UUID = "22222222-2222-4222-8222-222222222222";
const ORGANIZATION = "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b";

const ATTENDANT = {
  system_prompt: "You are the assistant.",
  tools: ["search-faq", "request-human"],
};

function payload(agentConfig: Record<string, unknown> = {}, message = "what time do you open?") {
  return {
    execution_id: VALID_UUID,
    execution_token: "a-very-long-token-value-1234567890",
    organization_id: ORGANIZATION,
    messages: [{ role: "user", content: message }],
    agent_config: {
      default_model: "openai/gpt-4o-mini",
      system_prompt: "organization prompt",
      ...agentConfig,
    },
  };
}

function withProfile(profile: Record<string, unknown> = {}, routing?: Record<string, string>) {
  return payload({
    agents: { attendant: { ...ATTENDANT, ...profile } },
    routing: routing ?? { default: "attendant", complaint: "human" },
  });
}

describe("handleExecution with agent profiles", () => {
  let redis: ReturnType<typeof createFakeRedis>;
  let db: Pool;
  let agentRegistry: AgentRegistry;
  let toolRegistry: UnifiedToolRegistry;
  /** What the engine was built with and what its step received. */
  let seen: {
    built: AgentDefinition[];
    stepTools: string[][];
    stepPrompts: (string | undefined)[];
  };

  beforeEach(async () => {
    callbackMock.updateStatus.mockClear();
    callbackMock.sendComplete.mockClear();
    auditMock.emitExecutionAudit.mockClear();
    gatewayMock.createLLMGateway.mockReset();
    gatewayMock.createLLMGateway.mockImplementation(() => new FakeLLMGateway());

    seen = { built: [], stepTools: [], stepPrompts: [] };
    routerMock.strategyRouter.build.mockReset();
    routerMock.strategyRouter.build.mockImplementation((agent: AgentDefinition) => {
      seen.built.push(agent);
      let stepped = false;
      return {
        strategy: "direct" as const,
        async plan() {
          return { goal: "g", steps: [], estimatedComplexity: "low" as const };
        },
        async step(
          _plan: unknown,
          _index: number,
          tools: Array<{ name: string }>,
          context: AgentExecutionContext,
        ) {
          stepped = true;
          seen.stepTools.push(tools.map((t) => t.name).sort());
          seen.stepPrompts.push(context.systemPrompt);
          return { stepIndex: 0, success: true, durationMs: 1 };
        },
        async observe(stepResult: { stepIndex: number; success: boolean; durationMs: number }) {
          return { stepIndex: 0, summary: "ok", success: true, raw: stepResult, stopSignal: true };
        },
        async shouldContinue() {
          return !stepped;
        },
        async synthesize() {
          return {
            answer: "done",
            observations: [],
            totalSteps: 1,
            strategy: "direct" as const,
            escalated: false,
            retriesUsed: 0,
          };
        },
      };
    });

    redis = createFakeRedis();
    await redis.flushall();
    db = { query: vi.fn(), connect: vi.fn() } as unknown as Pool;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (AgentRegistry as any).instance = undefined;
    UnifiedToolRegistry.resetForTests();
    agentRegistry = AgentRegistry.getInstance();
    toolRegistry = UnifiedToolRegistry.getInstance();
    for (const name of ["search-faq", "request-human", "create-appointment"]) {
      toolRegistry.registerToolDefinition(tool(name));
    }
    resetRetrieverForTests();
  });

  afterEach(() => {
    resetRetrieverForTests();
  });

  function ctx(): ExecutionContext {
    return { db, redis, agentRegistry, toolRegistry, agentRouter: createAgentRouter() };
  }

  function completePayload() {
    expect(callbackMock.sendComplete).toHaveBeenCalledTimes(1);
    return callbackMock.sendComplete.mock.calls[0]?.[2] as Record<string, unknown>;
  }

  it("without profiles, runs the registered agent with every tool and the organization prompt", async () => {
    agentRegistry.register(new StubMessageAnalyzer("question"));
    agentRegistry.register(new StubScheduler());

    await handleExecution(payload(), ctx());

    expect(seen.built.map((agent) => agent.name)).toEqual(["scheduler"]);
    expect(seen.stepTools[0]).toEqual(["create-appointment", "request-human", "search-faq"]);
    expect(seen.stepPrompts[0]).toContain("organization prompt");
    expect(completePayload()["response_text"]).toBe("done");
  });

  it("with a profile, runs it with its prompt and only its tools, with no agent registered", async () => {
    agentRegistry.register(new StubMessageAnalyzer("question"));

    await handleExecution(withProfile(), ctx());

    expect(seen.built).toHaveLength(1);
    expect(seen.built[0]).toMatchObject({
      name: "attendant",
      type: "surface",
      reasoning: { default: "react" },
    });
    expect(seen.stepTools[0]).toEqual(["request-human", "search-faq"]);
    expect(seen.stepPrompts[0]).toContain("You are the assistant.");
    expect(seen.stepPrompts[0]).not.toContain("organization prompt");
    expect(completePayload()["response_text"]).toBe("done");
  });

  it("keeps the organization's own deny list on top of the profile's tools", async () => {
    agentRegistry.register(new StubMessageAnalyzer("question"));

    await handleExecution({ ...withProfile(), account_denied_tools: ["request-human"] }, ctx());

    expect(seen.stepTools[0]).toEqual(["search-faq"]);
  });

  it("hands an intent routed to human to a person, without building an engine", async () => {
    agentRegistry.register(new StubMessageAnalyzer("complaint"));

    await handleExecution(withProfile(), ctx());

    expect(seen.built).toHaveLength(0);
    expect(completePayload()).toMatchObject({ response_text: "", strategy: "request-human" });
  });

  it("uses the profile's model for the agent", async () => {
    agentRegistry.register(new StubMessageAnalyzer("question"));

    await handleExecution(withProfile({ model: "openai/gpt-4o" }), ctx());

    const models = gatewayMock.createLLMGateway.mock.calls.map(
      ([config]) => (config as { default_model?: string }).default_model,
    );
    expect(models).toContain("openai/gpt-4o-mini");
    expect(models).toContain("openai/gpt-4o");
  });

  it("fails the run, with nothing for the customer, when a profile lists an unknown tool", async () => {
    agentRegistry.register(new StubMessageAnalyzer("question"));

    await expect(
      handleExecution(withProfile({ tools: ["search-faq", "read-stars"] }), ctx()),
    ).resolves.toBeUndefined();

    expect(seen.built).toHaveLength(0);
    expect(completePayload()).toMatchObject({ response_text: "", strategy: "failed" });
    expect(await redis.get(`harness:dedup:${VALID_UUID}`)).toBe("1");
  });

  it("refuses a dispatch whose routing points to a profile that was not sent", async () => {
    agentRegistry.register(new StubMessageAnalyzer("question"));

    await expect(
      handleExecution(withProfile({}, { default: "seller" }), ctx()),
    ).rejects.toBeInstanceOf(UnprocessablePayloadError);
    expect(callbackMock.sendComplete).not.toHaveBeenCalled();
  });

  describe("automatic consult", () => {
    const AUTO = { knowledge: { mode: "auto", intents: ["question"], on_no_match: "handoff" } };
    const CHUNK = {
      chunkId: 7,
      documentId: 3,
      content: "We open at 10am, Monday to Saturday.",
      score: 0.9,
      source: "faq",
      title: "Opening hours",
      metadata: {},
    };

    it("puts the excerpts after the profile's prompt", async () => {
      agentRegistry.register(new StubMessageAnalyzer("question"));
      const retrieve = vi.fn().mockResolvedValue([CHUNK]);
      setRetriever({ retrieve });

      await handleExecution(withProfile(AUTO), ctx());

      expect(retrieve).toHaveBeenCalledWith(
        expect.objectContaining({
          query: "what time do you open?",
          organizationId: ORGANIZATION,
          source: "faq",
        }),
      );
      const prompt = seen.stepPrompts[0] ?? "";
      expect(prompt.indexOf("You are the assistant.")).toBe(0);
      expect(prompt).toContain("[1] Opening hours\nWe open at 10am, Monday to Saturday.");
      expect(completePayload()["response_text"]).toBe("done");
    });

    it("hands off, without running the agent, when nothing relevant is found", async () => {
      agentRegistry.register(new StubMessageAnalyzer("question"));
      setRetriever({ retrieve: vi.fn().mockResolvedValue([]) });

      await handleExecution(withProfile(AUTO), ctx());

      expect(seen.built).toHaveLength(0);
      expect(completePayload()).toMatchObject({
        response_text: "",
        strategy: "request-human",
        handoff_reason: "no_knowledge_match",
      });
    });

    it("audits the no-match handoff as an escalation before the /complete callback", async () => {
      agentRegistry.register(new StubMessageAnalyzer("question"));
      setRetriever({ retrieve: vi.fn().mockResolvedValue([]) });

      await handleExecution(withProfile(AUTO), ctx());

      expect(auditMock.emitExecutionAudit).toHaveBeenCalledTimes(1);
      expect(auditMock.emitExecutionAudit).toHaveBeenCalledWith({
        executionId: VALID_UUID,
        organizationId: ORGANIZATION,
        agentName: "attendant",
        toolName: "request-human",
        actionType: "escalation",
        actionDetails: {
          escalation_reason: "no_knowledge_match",
          path: "main",
          strategy: "request-human",
          intent: "question",
          profile: "attendant",
        },
        result: "pending_approval",
      });
      expect(completePayload()).toMatchObject({ handoff_reason: "no_knowledge_match" });
      const audited = auditMock.emitExecutionAudit.mock.invocationCallOrder[0] ?? Infinity;
      const completed = callbackMock.sendComplete.mock.invocationCallOrder[0] ?? -Infinity;
      expect(audited).toBeLessThan(completed);
    });

    it("keeps the excerpts when a tight budget compresses the profile's prompt", async () => {
      agentRegistry.register(new StubMessageAnalyzer("question"));
      setRetriever({ retrieve: vi.fn().mockResolvedValue([CHUNK]) });
      // 300 lines: the budget enforcer cuts whole lines, so the prompt needs
      // many of them to be compressible.
      const longPrompt = Array.from(
        { length: 300 },
        (_, i) => `Rule ${i}: answer politely and keep the reply short.`,
      ).join("\n");

      await handleExecution(
        payload({
          agents: { attendant: { ...ATTENDANT, ...AUTO, system_prompt: longPrompt } },
          routing: { default: "attendant" },
          max_context_tokens: 600,
        }),
        ctx(),
      );

      const prompt = seen.stepPrompts[0] ?? "";
      expect(prompt).toContain("[1] Opening hours\nWe open at 10am, Monday to Saturday.");
      expect(prompt.startsWith("Rule 0:")).toBe(true);
      expect(prompt).not.toContain("Rule 299:");
      expect(prompt.length).toBeLessThan(longPrompt.length);
      expect(completePayload()["response_text"]).toBe("done");
    });

    it("hands off, saying why, when retrieval is not available", async () => {
      agentRegistry.register(new StubMessageAnalyzer("question"));

      await handleExecution(withProfile(AUTO), ctx());

      expect(seen.built).toHaveLength(0);
      expect(completePayload()).toMatchObject({
        strategy: "request-human",
        handoff_reason: "knowledge_unavailable",
      });
    });

    it("runs the agent without excerpts when the profile says answer", async () => {
      agentRegistry.register(new StubMessageAnalyzer("question"));
      setRetriever({ retrieve: vi.fn().mockResolvedValue([]) });

      await handleExecution(
        withProfile({ knowledge: { mode: "auto", on_no_match: "answer" } }),
        ctx(),
      );

      expect(seen.stepPrompts[0]).not.toContain("Knowledge base excerpts");
      expect(completePayload()["response_text"]).toBe("done");
    });

    it("does not consult for an intent the profile does not list", async () => {
      agentRegistry.register(new StubMessageAnalyzer("unknown"));
      const retrieve = vi.fn().mockResolvedValue([CHUNK]);
      setRetriever({ retrieve });

      await handleExecution(withProfile(AUTO), ctx());

      expect(retrieve).not.toHaveBeenCalled();
      expect(seen.stepPrompts[0]).not.toContain("Knowledge base excerpts");
      expect(completePayload()["response_text"]).toBe("done");
    });
  });
});
