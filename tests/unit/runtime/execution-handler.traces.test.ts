/**
 * Trace steps of an execution: what the handler records, on every path, and
 * what it never lets into a step (the customer's message, the prompt, the
 * answer). The recorder itself is real; only `sendTraces` is a mock, so the
 * entries asserted here are the ones that would go to the backend.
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
const routerMock = vi.hoisted(() => ({ strategyRouter: { build: vi.fn() } }));
const configMock = vi.hoisted(() => ({ traceContent: "summary" as "summary" | "none" }));
const recorderSpy = vi.hoisted(() => ({ created: 0 }));
const correlationMock = vi.hoisted(() => ({ resolveActive: vi.fn() }));
const workflowMock = vi.hoisted(() => ({ runWorkflow: vi.fn() }));

vi.mock("../../../src/integration/bevox-callback", async () => {
  const actual = await vi.importActual<typeof import("../../../src/integration/bevox-callback")>(
    "../../../src/integration/bevox-callback",
  );
  return { ...actual, ...callbackMock };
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
vi.mock("../../../src/config/harness-config", async () => {
  const actual = await vi.importActual<typeof import("../../../src/config/harness-config")>(
    "../../../src/config/harness-config",
  );
  return {
    ...actual,
    getHarnessConfig: () => ({
      ...actual.getHarnessConfig(),
      harness: { ...actual.getHarnessConfig().harness, traceContent: configMock.traceContent },
    }),
  };
});
vi.mock("../../../src/observability/trace-recorder", async () => {
  const actual = await vi.importActual<typeof import("../../../src/observability/trace-recorder")>(
    "../../../src/observability/trace-recorder",
  );
  return {
    ...actual,
    createTraceRecorder: (options: Parameters<typeof actual.createTraceRecorder>[0]) => {
      recorderSpy.created += 1;
      return actual.createTraceRecorder(options);
    },
  };
});
vi.mock("../../../src/workflow/correlation-store.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/workflow/correlation-store.js")>(
    "../../../src/workflow/correlation-store.js",
  );
  return {
    ...actual,
    CorrelationStore: vi.fn().mockImplementation(function () {
      return correlationMock;
    }),
  };
});
vi.mock("../../../src/workflow/engine.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/workflow/engine.js")>(
    "../../../src/workflow/engine.js",
  );
  return { ...actual, runWorkflow: workflowMock.runWorkflow };
});

import type { TraceEntry } from "../../../src/integration/bevox-callback.js";
import { UsageDecorator } from "../../../src/integration/llm/usage-decorator.js";
import type { LLMResponse } from "../../../src/integration/llm-gateway.js";
import {
  calculateCostCents,
  calculateCostMicros,
} from "../../../src/observability/cost-calculator.js";
import { handleExecution, type ExecutionContext } from "../../../src/runtime/execution-handler.js";
import { AgentRegistry } from "../../../src/agents/registry.js";
import { UnifiedToolRegistry } from "../../../src/tools/unified-registry.js";
import { WorkflowRegistry } from "../../../src/workflow/registry.js";
import { createAgentRouter } from "../../../src/runtime/agent-router.js";
import { BaseAgent } from "../../../src/agents/base-agent.js";
import type { AgentDefinition, AgentResult } from "../../../src/agents/types.js";
import type { AgentExecutionContext } from "../../../src/agents/execution-context.js";
import type { ToolCategory, ToolDefinition } from "../../../src/tools/types.js";
import type { ToolExecutor, TraceCallback } from "../../../src/reasoning/engine.js";
import { resetRetrieverForTests, setRetriever } from "../../../src/rag/registry.js";

// ---------------------------------------------------------------------------
// Markers: none of them may appear in any entry sent
// ---------------------------------------------------------------------------

const MARKER_INPUT = "MARKER-INPUT-123";
const MARKER_PROMPT = "MARKER-PROMPT-123";
const MARKER_ANSWER = "MARKER-ANSWER-123";
const MARKERS = [MARKER_INPUT, MARKER_PROMPT, MARKER_ANSWER];

const EXECUTION_ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "test-token-for-trace-steps-0001";
const ORGANIZATION = "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b";

function payload(over: Record<string, unknown> = {}) {
  return {
    execution_id: EXECUTION_ID,
    execution_token: TOKEN,
    organization_id: ORGANIZATION,
    messages: [{ role: "user", content: `I want to book, ${MARKER_INPUT}` }],
    agent_config: { system_prompt: `You are the assistant. ${MARKER_PROMPT}` },
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Model: a fake gateway behind the real UsageDecorator, so onUsage runs
// ---------------------------------------------------------------------------

function llmReply(input: number, output: number): LLMResponse {
  return {
    content: `{"text":"${MARKER_ANSWER}"}`,
    tool_calls: [],
    usage: { input_tokens: input, output_tokens: output, total_tokens: input + output },
    model: "gpt-4o-mini",
    provider: "openai",
    latency_ms: 40,
  };
}

let llm: FakeLLMGateway;

// ---------------------------------------------------------------------------
// Agents and tools
// ---------------------------------------------------------------------------

class StubAnalyzer extends BaseAgent {
  constructor(private readonly intent = "scheduling") {
    super({
      name: "message-analyzer",
      type: "pipeline",
      description: "t",
      reasoning: { default: "direct" },
      permissions: { required: [], denied: [] },
    });
  }
  async execute(ctx: AgentExecutionContext): Promise<AgentResult> {
    await ctx.llmClient.complete({
      model: "gpt-4o-mini",
      role: "classify",
      system: "classify",
      user: ctx.messages?.map((m) => m.content).join("\n") ?? "",
    });
    return {
      success: true,
      output: {
        intent: this.intent,
        sentiment: "positive",
        sentimentConfidence: 0.9,
        topics: [MARKER_INPUT],
        urgency: "medium",
      },
    };
  }
}

class StubScheduler extends BaseAgent {
  constructor(extra: Partial<AgentDefinition> = {}) {
    super({
      name: "scheduler",
      type: "surface",
      description: "t",
      reasoning: { default: "react" },
      permissions: { required: [], denied: [] },
      ...extra,
    });
  }
  async execute(): Promise<AgentResult> {
    return { success: true, output: "ok" };
  }
}

function tool(name: string, category: ToolCategory, data: unknown): ToolDefinition {
  return {
    name,
    description: `${name} (test)`,
    category,
    agentType: "surface",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { success: true as const, data };
    },
  };
}

// ---------------------------------------------------------------------------
// Engine: a script of model calls and tool calls, one step
// ---------------------------------------------------------------------------

interface Script {
  llmCalls?: number;
  tools?: Array<{ name: string; params: unknown }>;
  outcome?: "answer" | "none";
  stepThrows?: Error;
}

const seen = { costCents: -1 };

function scriptedEngine(script: Script) {
  let stepped = false;
  return {
    strategy: "react" as const,
    async plan() {
      return { goal: "g", steps: [], estimatedComplexity: "low" as const };
    },
    async step(
      _plan: unknown,
      stepIndex: number,
      _tools: unknown,
      context: AgentExecutionContext,
      executeTool: ToolExecutor,
      traceCallback?: TraceCallback,
    ) {
      stepped = true;
      if (script.stepThrows) throw script.stepThrows;
      for (let i = 0; i < (script.llmCalls ?? 1); i++) {
        await context.llmClient.complete({
          model: "gpt-4o-mini",
          role: "reason",
          system: context.systemPrompt ?? "",
          user: "go",
        });
      }
      let toolOutput: unknown;
      for (const call of script.tools ?? []) {
        toolOutput = await executeTool(call.name, call.params, context);
      }
      const stepResult = {
        stepIndex,
        success: true,
        toolName: script.tools?.at(-1)?.name,
        toolParams: { text: MARKER_ANSWER },
        toolOutput: toolOutput ?? MARKER_ANSWER,
        thinkingTrace: MARKER_ANSWER,
        durationMs: 1,
      };
      traceCallback?.({
        engineStrategy: "react",
        stepIndex,
        stepResult,
        observation: {
          stepIndex,
          summary: MARKER_ANSWER,
          success: true,
          raw: stepResult,
          stopSignal: true,
        },
        resolvedSystemPrompt: context.systemPrompt,
      });
      return stepResult;
    },
    async observe(stepResult: { stepIndex: number; success: boolean }) {
      return {
        stepIndex: stepResult.stepIndex,
        summary: MARKER_ANSWER,
        success: true,
        raw: stepResult,
        stopSignal: true,
      };
    },
    async shouldContinue() {
      return !stepped;
    },
    async synthesize(_obs: unknown, _plan: unknown, context: AgentExecutionContext) {
      seen.costCents = context.costAccumulator?.costCents ?? -1;
      return {
        answer: MARKER_ANSWER,
        observations: [],
        totalSteps: 1,
        strategy: "react" as const,
        escalated: false,
        retriesUsed: 0,
        outcome: script.outcome ?? "answer",
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Every entry passed to sendTraces, once the background sends have happened. */
async function sentEntries(): Promise<TraceEntry[]> {
  await vi.waitFor(() => expect(callbackMock.sendTraces).toHaveBeenCalled());
  // Let any batch still in flight reach the mock.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return callbackMock.sendTraces.mock.calls.flatMap((call) => call[2] as TraceEntry[]);
}

function expectNoMarker(entries: TraceEntry[], markers: string[] = MARKERS): void {
  const text = JSON.stringify(entries);
  for (const marker of markers) expect(text).not.toContain(marker);
}

function types(entries: TraceEntry[]): string[] {
  return entries.map((e) => e.type);
}

describe("handleExecution trace steps", () => {
  let redis: ReturnType<typeof createFakeRedis>;
  let db: Pool;
  let agentRegistry: AgentRegistry;
  let toolRegistry: UnifiedToolRegistry;

  beforeEach(async () => {
    for (const fn of Object.values(callbackMock)) fn.mockReset();
    callbackMock.updateStatus.mockResolvedValue(undefined);
    callbackMock.sendComplete.mockResolvedValue(undefined);
    callbackMock.sendStream.mockResolvedValue(undefined);
    callbackMock.sendTraces.mockResolvedValue({ accepted: 0, rejected: 0 });
    configMock.traceContent = "summary";
    recorderSpy.created = 0;
    seen.costCents = -1;
    correlationMock.resolveActive.mockReset();
    correlationMock.resolveActive.mockResolvedValue(null);
    workflowMock.runWorkflow.mockReset();

    llm = new FakeLLMGateway({
      responses: [llmReply(100, 20), llmReply(250, 40), llmReply(333, 77), llmReply(1000, 9)],
      defaultResponse: llmReply(10, 5),
    });
    gatewayMock.createLLMGateway.mockReset();
    gatewayMock.createLLMGateway.mockImplementation(
      (_config: unknown, options?: { onUsage?: ConstructorParameters<typeof UsageDecorator>[1] }) =>
        new UsageDecorator(llm, options?.onUsage ?? (() => undefined)),
    );
    routerMock.strategyRouter.build.mockReset();
    routerMock.strategyRouter.build.mockImplementation(() =>
      scriptedEngine({ tools: [{ name: "lookup-hours", params: { day: "monday" } }] }),
    );

    redis = createFakeRedis();
    await redis.flushall();
    db = { query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn() } as unknown as Pool;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (AgentRegistry as any).instance = undefined;
    UnifiedToolRegistry.resetForTests();
    WorkflowRegistry.resetForTests();
    agentRegistry = AgentRegistry.getInstance();
    toolRegistry = UnifiedToolRegistry.getInstance();
    toolRegistry.registerToolDefinition(
      tool("lookup-hours", "knowledge", { opens: 8, closes: 18, days: "mon-sat" }),
    );
    toolRegistry.registerToolDefinition(
      tool("send-message", "messaging", { sent: true, echo: MARKER_ANSWER }),
    );
    toolRegistry.registerToolDefinition(tool("request-human", "messaging", { queued: true }));
    resetRetrieverForTests();
  });

  afterEach(() => {
    resetRetrieverForTests();
  });

  function ctx(): ExecutionContext {
    return { db, redis, agentRegistry, toolRegistry, agentRouter: createAgentRouter() };
  }

  // -------------------------------------------------------------------------
  // The answer path
  // -------------------------------------------------------------------------

  describe("an answer", () => {
    beforeEach(() => {
      agentRegistry.register(new StubAnalyzer());
      agentRegistry.register(new StubScheduler());
    });

    it("records the model calls, the classification, the tool, the observation and the outcome", async () => {
      await handleExecution(payload(), ctx(), { attempt: 2 });
      const entries = await sentEntries();

      expect(types(entries)).toEqual([
        "llm",
        "classification",
        "llm",
        "tool_call",
        "observation",
        "outcome",
      ]);
      expect(entries.map((e) => e.step)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(entries.every((e) => e.attempt === 2)).toBe(true);
      expect(entries[0]).toMatchObject({
        name: "classify",
        content: "role: classify; model: gpt-4o-mini",
        model: "gpt-4o-mini",
        usage: { prompt_tokens: 100, completion_tokens: 20 },
        // 100 * 15 + 20 * 60 = 2_700 millionths of a cent = 27 millionths of a dollar
        cost_usd_micros: 27,
        duration_ms: 40,
      });
      expect(entries[0]).not.toHaveProperty("input");
      expect(entries[0]).not.toHaveProperty("output");
      expect(entries[1]).toMatchObject({
        name: "analyzer",
        content: "intent: scheduling; sentiment: positive; urgency: medium",
      });
      expect(entries[3]).toMatchObject({
        name: "lookup-hours",
        content: "ok",
        input: { day: "monday" },
        output: { opens: 8, closes: 18, days: "mon-sat" },
        is_error: false,
      });
      expect(entries[4]).toMatchObject({
        name: "react",
        content: "step 0; ok; tool: lookup-hours; stop",
      });
      expect(entries[5]).toMatchObject({ name: "react", content: "react" });
      expect(
        callbackMock.sendTraces.mock.calls.every((c) => c[0] === EXECUTION_ID && c[1] === TOKEN),
      ).toBe(true);
    });

    it("lets no part of the customer's message, the prompt or the answer into any entry", async () => {
      await handleExecution(payload(), ctx());
      const entries = await sentEntries();

      // The execution did carry the markers where they belong.
      const complete = callbackMock.sendComplete.mock.calls[0]?.[2] as { response_text: string };
      expect(complete.response_text).toBe(MARKER_ANSWER);
      expect(JSON.stringify(llm.calls)).toContain(MARKER_INPUT);
      expect(JSON.stringify(llm.calls)).toContain(MARKER_PROMPT);

      expect(types(entries)).toContain("tool_call");
      expectNoMarker(entries);
    });

    it("keeps no text of messaging tools, of a denied tool or of a tool that does not exist", async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (AgentRegistry as any).instance = undefined;
      agentRegistry = AgentRegistry.getInstance();
      agentRegistry.register(new StubAnalyzer());
      agentRegistry.register(
        new StubScheduler({ permissions: { required: [], denied: ["request-human"] } }),
      );
      routerMock.strategyRouter.build.mockImplementation(() =>
        scriptedEngine({
          tools: [
            {
              name: "send-message",
              params: { text: MARKER_ANSWER, to: MARKER_INPUT, priority: 2 },
            },
            { name: "request-human", params: { reason: MARKER_INPUT } },
            { name: "no-such-tool", params: { text: MARKER_INPUT } },
          ],
        }),
      );

      await handleExecution(payload(), ctx());
      const entries = await sentEntries();
      const toolSteps = entries.filter((e) => e.type === "tool_call");

      expect(toolSteps.map((e) => [e.name, e.content])).toEqual([
        ["send-message", "ok"],
        ["request-human", "permission denied"],
        ["no-such-tool", "tool not found"],
      ]);
      expect(toolSteps[0]).toMatchObject({
        input: {
          text: `[text: ${MARKER_ANSWER.length} chars]`,
          to: `[text: ${MARKER_INPUT.length} chars]`,
          priority: 2,
        },
        output: { sent: true, echo: `[text: ${MARKER_ANSWER.length} chars]` },
      });
      expectNoMarker(entries);
    });

    it("sends /complete before the batch that carries the outcome", async () => {
      await handleExecution(payload(), ctx());
      const entries = await sentEntries();
      expect(types(entries)).toContain("outcome");

      const outcomeCall = callbackMock.sendTraces.mock.calls.findIndex((c) =>
        (c[2] as TraceEntry[]).some((e) => e.type === "outcome"),
      );
      const tracesOrder = callbackMock.sendTraces.mock.invocationCallOrder[outcomeCall] ?? -1;
      const completeOrder = callbackMock.sendComplete.mock.invocationCallOrder[0] ?? Infinity;
      expect(completeOrder).toBeLessThan(tracesOrder);
    });

    it.each([14, 15, 16, 17, 18])(
      "sends /complete first even when the outcome fills a batch (%i model calls)",
      async (llmCalls) => {
        routerMock.strategyRouter.build.mockImplementation(() => scriptedEngine({ llmCalls }));
        await handleExecution(payload(), ctx());
        await sentEntries();
        await vi.waitFor(() => {
          const all = callbackMock.sendTraces.mock.calls.flatMap((c) => c[2] as TraceEntry[]);
          expect(all.some((e) => e.type === "outcome")).toBe(true);
        });

        const outcomeCall = callbackMock.sendTraces.mock.calls.findIndex((c) =>
          (c[2] as TraceEntry[]).some((e) => e.type === "outcome"),
        );
        const tracesOrder = callbackMock.sendTraces.mock.invocationCallOrder[outcomeCall] ?? -1;
        const completeOrder = callbackMock.sendComplete.mock.invocationCallOrder[0] ?? Infinity;
        expect(completeOrder).toBeLessThan(tracesOrder);
      },
    );

    it("adds up, in the model steps, to the usage of /complete and to the cost accumulator", async () => {
      routerMock.strategyRouter.build.mockImplementation(() => scriptedEngine({ llmCalls: 3 }));
      await handleExecution(payload(), ctx());
      const entries = await sentEntries();
      const llmSteps = entries.filter((e) => e.type === "llm");
      expect(llmSteps).toHaveLength(4);

      const complete = callbackMock.sendComplete.mock.calls[0]?.[2] as {
        usage: { prompt_tokens: number; completion_tokens: number };
      };
      const sum = (pick: (e: TraceEntry) => number | undefined) =>
        llmSteps.reduce((total, e) => total + (pick(e) ?? 0), 0);
      expect(sum((e) => e.usage?.prompt_tokens)).toBe(complete.usage.prompt_tokens);
      expect(sum((e) => e.usage?.completion_tokens)).toBe(complete.usage.completion_tokens);
      expect(complete.usage).toEqual({ prompt_tokens: 1683, completion_tokens: 146 });
      // Each model step carries the fine estimate of its own call...
      for (const e of llmSteps) {
        expect(e.cost_usd_micros).toBe(
          calculateCostMicros(
            e.model!,
            e.usage?.prompt_tokens ?? 0,
            e.usage?.completion_tokens ?? 0,
          ),
        );
      }
      // ...while the ceiling keeps counting the same calls in cents, rounded up.
      expect(seen.costCents).toBeGreaterThan(0);
      expect(
        sum((e) =>
          calculateCostCents(
            e.model!,
            e.usage?.prompt_tokens ?? 0,
            e.usage?.completion_tokens ?? 0,
          ),
        ),
      ).toBe(seen.costCents);
      expect(sum((e) => e.cost_usd_micros)).toBeLessThan(seen.costCents * 10_000);
    });

    it("sends no input and no output, and the type as content, when TRACE_CONTENT=none", async () => {
      configMock.traceContent = "none";
      await handleExecution(payload(), ctx());
      const entries = await sentEntries();

      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(entry).not.toHaveProperty("input");
        expect(entry).not.toHaveProperty("output");
        expect(entry.content).toBe(entry.type);
      }
    });

    it("sends the attempt with running: 1 by default, the given one otherwise", async () => {
      await handleExecution(payload(), ctx());
      expect(callbackMock.updateStatus).toHaveBeenCalledWith(EXECUTION_ID, TOKEN, "running", {
        attempt: 1,
      });
      expect((await sentEntries()).every((e) => e.attempt === 1)).toBe(true);

      callbackMock.updateStatus.mockClear();
      await redis.flushall();
      await handleExecution(payload(), ctx(), { attempt: 4 });
      expect(callbackMock.updateStatus).toHaveBeenCalledWith(EXECUTION_ID, TOKEN, "running", {
        attempt: 4,
      });
    });
  });

  // -------------------------------------------------------------------------
  // The other paths
  // -------------------------------------------------------------------------

  it("records the request-human route", async () => {
    agentRegistry.register(new StubAnalyzer());
    await handleExecution(payload(), ctx());
    const entries = await sentEntries();

    expect(types(entries)).toEqual(["llm", "classification", "outcome"]);
    expect(entries[2]).toMatchObject({ name: "request-human", content: "request-human" });
    const outcomeOrder = callbackMock.sendTraces.mock.invocationCallOrder[0] ?? -1;
    expect(callbackMock.sendComplete.mock.invocationCallOrder[0]).toBeLessThan(outcomeOrder);
    expectNoMarker(entries);
  });

  describe("an agent profile", () => {
    const AUTO = { knowledge: { mode: "auto", intents: ["question"], on_no_match: "handoff" } };
    const CHUNK = {
      chunkId: 7,
      documentId: 3,
      content: `We open at 10am. ${MARKER_ANSWER}`,
      score: 0.9,
      source: "faq",
      title: MARKER_ANSWER,
      metadata: {},
    };
    function withProfile() {
      return payload({
        agent_config: {
          system_prompt: `org prompt ${MARKER_PROMPT}`,
          agents: {
            attendant: {
              system_prompt: `You are the assistant. ${MARKER_PROMPT}`,
              tools: ["lookup-hours"],
              ...AUTO,
            },
          },
          routing: { default: "attendant" },
        },
      });
    }

    it("records the consult with ids and scores only, then the run", async () => {
      agentRegistry.register(new StubAnalyzer("question"));
      setRetriever({ retrieve: vi.fn().mockResolvedValue([CHUNK]) });

      await handleExecution(withProfile(), ctx());
      const entries = await sentEntries();

      expect(types(entries)).toEqual([
        "llm",
        "classification",
        "retrieval",
        "llm",
        "tool_call",
        "observation",
        "outcome",
      ]);
      expect(entries[2]).toMatchObject({
        name: "knowledge",
        content: "status: found; excerpts used: 1",
        output: {
          status: "found",
          excerpts: 1,
          sources: [{ document_id: 3, chunk_id: 7, score: 0.9 }],
        },
      });
      expectNoMarker(entries);
    });

    it("records the handoff when nothing is found", async () => {
      agentRegistry.register(new StubAnalyzer("question"));
      setRetriever({ retrieve: vi.fn().mockResolvedValue([]) });

      await handleExecution(withProfile(), ctx());
      const entries = await sentEntries();

      expect(types(entries)).toEqual(["llm", "classification", "retrieval", "outcome"]);
      expect(entries[3]).toMatchObject({
        name: "request-human",
        content: "request-human: no_knowledge_match",
      });
    });
  });

  describe("a workflow", () => {
    beforeEach(() => {
      agentRegistry.register(new StubAnalyzer());
      agentRegistry.register(new StubScheduler({ workflow: "wf-test" }));
      WorkflowRegistry.getInstance().register({
        id: "wf-test",
        version: 1,
        description: "t",
        steps: [],
      });
    });

    function workflowRuns(status: "completed" | "suspended" | "failed") {
      workflowMock.runWorkflow.mockImplementation(
        async (opts: {
          context: AgentExecutionContext;
          toolExecutor: (
            name: string,
            params: unknown,
            ctx: AgentExecutionContext,
          ) => Promise<unknown>;
        }) => {
          await opts.context.llmClient.complete({
            model: "gpt-4o-mini",
            role: "execute",
            system: "s",
            user: "u",
          });
          await opts.toolExecutor("lookup-hours", { day: "monday" }, opts.context);
          await opts.toolExecutor("no-such-tool", { text: MARKER_INPUT }, opts.context);
          return { workflowExecutionId: "wf-1", status, stepOutputs: {}, error: MARKER_ANSWER };
        },
      );
    }

    it("records its model calls, its tools and the outcome", async () => {
      workflowRuns("completed");
      await handleExecution(payload(), ctx());
      const entries = await sentEntries();

      expect(types(entries)).toEqual([
        "llm",
        "classification",
        "llm",
        "tool_call",
        "tool_call",
        "outcome",
      ]);
      expect(entries[4]).toMatchObject({ name: "no-such-tool", content: "tool not found" });
      expect(entries[5]).toMatchObject({ name: "workflow", content: "workflow: completed" });
      expectNoMarker(entries);
    });

    it("records a failed workflow as an error, without its error text", async () => {
      workflowRuns("failed");
      await handleExecution(payload(), ctx());
      const entries = await sentEntries();
      expect(entries.at(-1)).toMatchObject({
        type: "outcome",
        content: "workflow: failed",
        is_error: true,
      });
      expectNoMarker(entries);
    });

    it("records a suspended workflow and sends the attempt with running again", async () => {
      workflowRuns("suspended");
      await handleExecution(payload(), ctx(), { attempt: 3 });
      const entries = await sentEntries();

      expect(entries.at(-1)).toMatchObject({ type: "outcome", name: "suspended" });
      expect(callbackMock.sendComplete).not.toHaveBeenCalled();
      const running = callbackMock.updateStatus.mock.calls.filter((c) => c[2] === "running");
      expect(running).toEqual([
        [EXECUTION_ID, TOKEN, "running", { attempt: 3 }],
        [EXECUTION_ID, TOKEN, "running", { attempt: 3 }],
      ]);
    });
  });

  describe("the Model C path", () => {
    function modelCPayload() {
      return payload({
        conversation: { id: "conv-1", contact_id: 12345 },
        agent_config: {
          system_prompt: `You are the assistant. ${MARKER_PROMPT}`,
          sdr_profile: { enabled: true },
        },
      });
    }
    beforeEach(() => {
      correlationMock.resolveActive.mockResolvedValue({
        workflowExecutionId: "wf-exec-001",
        organizationId: ORGANIZATION,
        contactKey: "12345",
        suspendToken: null,
        resumeEvent: "reply:inbound",
        status: "suspended",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        workflowVersion: 1,
      });
    });

    it("records its model calls, its tools and the outcome", async () => {
      agentRegistry.register(new StubScheduler());
      routerMock.strategyRouter.build.mockImplementation(() =>
        scriptedEngine({
          tools: [
            { name: "lookup-hours", params: { day: "monday" } },
            { name: "send-message", params: { text: MARKER_ANSWER } },
          ],
        }),
      );

      await handleExecution(modelCPayload(), ctx());
      const entries = await sentEntries();

      expect(types(entries)).toEqual(["llm", "tool_call", "tool_call", "outcome"]);
      expect(entries[3]).toMatchObject({ name: "react", content: "react" });
      expect(callbackMock.sendComplete).toHaveBeenCalledOnce();
      const outcomeOrder = callbackMock.sendTraces.mock.invocationCallOrder[0] ?? -1;
      expect(callbackMock.sendComplete.mock.invocationCallOrder[0]).toBeLessThan(outcomeOrder);
      expectNoMarker(entries);
    });

    it("records the handoff when there is no surface agent", async () => {
      await handleExecution(modelCPayload(), ctx());
      const entries = await sentEntries();
      expect(types(entries)).toEqual(["outcome"]);
      expect(entries[0]).toMatchObject({ name: "request-human", content: "request-human" });
    });

    it("records an error that leaves without /complete", async () => {
      agentRegistry.register(new StubScheduler());
      routerMock.strategyRouter.build.mockImplementation(() => scriptedEngine({ outcome: "none" }));

      await expect(handleExecution(modelCPayload(), ctx())).rejects.toThrow();
      const entries = await sentEntries();
      expect(callbackMock.sendComplete).not.toHaveBeenCalled();
      expect(entries.at(-1)).toMatchObject({
        type: "outcome",
        name: "error",
        content: "error: NoUsableAnswerError; no /complete sent",
        is_error: true,
      });
    });
  });

  describe("the error boundary", () => {
    beforeEach(() => {
      agentRegistry.register(new StubAnalyzer());
      agentRegistry.register(new StubScheduler());
    });

    it("records a terminal failure by its class, after /complete(failed)", async () => {
      routerMock.strategyRouter.build.mockImplementation(() => scriptedEngine({ outcome: "none" }));
      await expect(handleExecution(payload(), ctx())).resolves.toBeUndefined();
      const entries = await sentEntries();

      expect(entries.at(-1)).toMatchObject({
        type: "outcome",
        name: "failed",
        content: "failed: NoUsableAnswerError",
        is_error: true,
      });
      const outcomeCall = callbackMock.sendTraces.mock.calls.length - 1;
      expect(callbackMock.sendComplete.mock.invocationCallOrder[0]).toBeLessThan(
        callbackMock.sendTraces.mock.invocationCallOrder[outcomeCall] ?? -1,
      );
    });

    it("records a transient failure, never its message, and still rethrows", async () => {
      routerMock.strategyRouter.build.mockImplementation(() =>
        scriptedEngine({ stepThrows: new Error(`backend down ${MARKER_INPUT}`) }),
      );
      await expect(handleExecution(payload(), ctx())).rejects.toThrow(MARKER_INPUT);
      const entries = await sentEntries();

      expect(entries.at(-1)).toMatchObject({
        type: "outcome",
        name: "failed",
        content: "failed: Error",
        is_error: true,
      });
      expect(entries.filter((e) => e.type === "outcome")).toHaveLength(1);
      expectNoMarker(entries);
    });
  });

  // -------------------------------------------------------------------------
  // Executions that stop before they run
  // -------------------------------------------------------------------------

  it("creates no recorder and sends nothing for an invalid payload", async () => {
    await expect(handleExecution({ bad: "payload" }, ctx())).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recorderSpy.created).toBe(0);
    expect(callbackMock.sendTraces).not.toHaveBeenCalled();
  });

  it("creates no recorder and sends nothing for a duplicate delivery", async () => {
    await redis.set(`harness:dedup:${EXECUTION_ID}`, "1");
    await handleExecution(payload(), ctx());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recorderSpy.created).toBe(0);
    expect(callbackMock.sendTraces).not.toHaveBeenCalled();
  });
});
