/**
 * The trace recorder exists for observability only: whatever it does, the
 * service to the customer must not change. Each flow below runs once with a
 * recorder that does nothing (the reference) and once per way a recorder can
 * fail; the callbacks the backend sees (order, arguments, /complete payload)
 * and the way the handler ends (return or rethrow) must be identical.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Pool } from "pg";

import { createFakeRedis } from "../../fakes/redis.fake.js";
import { FakeLLMGateway } from "../../fakes/llm-gateway.fake.js";

type Mode =
  | "noop"
  | "creation throws"
  | "every method throws"
  | "close rejects"
  | "send rejects"
  | "send throws synchronously"
  | "send never answers";

const state = vi.hoisted(() => ({
  mode: "noop" as string,
  log: [] as unknown[][],
}));

const callbackMock = vi.hoisted(() => ({
  updateStatus: vi.fn(async (...args: unknown[]) => {
    state.log.push(["updateStatus", ...args]);
  }),
  sendComplete: vi.fn(async (...args: unknown[]) => {
    state.log.push(["sendComplete", ...args]);
  }),
  sendStream: vi.fn(async (...args: unknown[]) => {
    state.log.push(["sendStream", ...args]);
  }),
  sendTraces: vi.fn(async () => ({ accepted: 0, rejected: 0 })),
}));
const gatewayMock = vi.hoisted(() => ({ createLLMGateway: vi.fn() }));
const routerMock = vi.hoisted(() => ({ strategyRouter: { build: vi.fn() } }));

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
vi.mock("../../../src/observability/trace-recorder", async () => {
  const actual = await vi.importActual<typeof import("../../../src/observability/trace-recorder")>(
    "../../../src/observability/trace-recorder",
  );
  const fail = (): never => {
    throw new Error("recorder failure");
  };
  return {
    ...actual,
    createTraceRecorder: (options: Parameters<typeof actual.createTraceRecorder>[0]) => {
      switch (state.mode) {
        case "noop":
          return {
            record: () => undefined,
            close: async () => undefined,
            stats: () => ({ recorded: 0, sent: 0, rejected: 0, dropped: 0 }),
          };
        case "creation throws":
          return fail();
        case "every method throws":
          return { record: fail, close: fail, stats: fail };
        case "close rejects":
          return {
            record: fail,
            close: () => Promise.reject(new Error("close failure")),
            stats: fail,
          };
        case "send rejects":
          return actual.createTraceRecorder({
            ...options,
            send: () => Promise.reject(new Error("backend down")),
          });
        case "send throws synchronously":
          return actual.createTraceRecorder({ ...options, send: fail });
        case "send never answers":
          return actual.createTraceRecorder({ ...options, send: () => new Promise(() => {}) });
        default:
          throw new Error(`unknown mode ${state.mode}`);
      }
    },
  };
});

import { UsageDecorator } from "../../../src/integration/llm/usage-decorator.js";
import { handleExecution, type ExecutionContext } from "../../../src/runtime/execution-handler.js";
import { AgentRegistry } from "../../../src/agents/registry.js";
import { UnifiedToolRegistry } from "../../../src/tools/unified-registry.js";
import { createAgentRouter } from "../../../src/runtime/agent-router.js";
import { BaseAgent } from "../../../src/agents/base-agent.js";
import type { AgentResult } from "../../../src/agents/types.js";
import type { AgentExecutionContext } from "../../../src/agents/execution-context.js";
import type { ToolExecutor, TraceCallback } from "../../../src/reasoning/engine.js";

const EXECUTION_ID = "33333333-3333-4333-8333-333333333333";
const TOKEN = "test-token-for-trace-failures-01";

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
  async execute(ctx: AgentExecutionContext): Promise<AgentResult> {
    await ctx.llmClient.complete({ model: "m", role: "classify", system: "s", user: "u" });
    return {
      success: true,
      output: { intent: "scheduling", sentiment: "positive", topics: [], urgency: "low" },
    };
  }
}

class StubScheduler extends BaseAgent {
  constructor() {
    super({
      name: "scheduler",
      type: "surface",
      description: "t",
      reasoning: { default: "react" },
      permissions: { required: [], denied: [] },
    });
  }
  async execute(): Promise<AgentResult> {
    return { success: true, output: "ok" };
  }
}

type Flow = "answer" | "request-human route" | "terminal error" | "transient error";

function engine(flow: Flow) {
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
      if (flow === "transient error") throw new Error("upstream unavailable");
      await context.llmClient.complete({ model: "m", role: "reason", system: "s", user: "u" });
      const output = await executeTool("lookup-hours", { day: "monday" }, context);
      await executeTool("no-such-tool", { text: "hi" }, context);
      const stepResult = {
        stepIndex,
        success: true,
        toolName: "lookup-hours",
        toolOutput: output,
        durationMs: 1,
      };
      traceCallback?.({
        engineStrategy: "react",
        stepIndex,
        stepResult,
        observation: { stepIndex, summary: "s", success: true, raw: stepResult, stopSignal: true },
      });
      return stepResult;
    },
    async observe(stepResult: { stepIndex: number }) {
      return { stepIndex: stepResult.stepIndex, summary: "s", success: true, raw: stepResult };
    },
    async shouldContinue() {
      return !stepped;
    },
    async synthesize() {
      return {
        answer: "We open at 8.",
        observations: [],
        totalSteps: 1,
        strategy: "react" as const,
        escalated: false,
        retriesUsed: 0,
        outcome: flow === "terminal error" ? ("none" as const) : ("answer" as const),
      };
    },
  };
}

interface RunResult {
  log: unknown[][];
  ending: { returned: unknown } | { threw: string; name: string; message: string };
}

async function run(flow: Flow, mode: Mode): Promise<RunResult> {
  state.mode = mode;
  state.log = [];

  const llm = new FakeLLMGateway({
    defaultResponse: {
      content: "ok",
      tool_calls: [],
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
      model: "gpt-4o-mini",
      provider: "openai",
      latency_ms: 1,
    },
  });
  gatewayMock.createLLMGateway.mockImplementation(
    (_config: unknown, options?: { onUsage?: ConstructorParameters<typeof UsageDecorator>[1] }) =>
      new UsageDecorator(llm, options?.onUsage ?? (() => undefined)),
  );
  routerMock.strategyRouter.build.mockImplementation(() => engine(flow));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (AgentRegistry as any).instance = undefined;
  UnifiedToolRegistry.resetForTests();
  const agentRegistry = AgentRegistry.getInstance();
  const toolRegistry = UnifiedToolRegistry.getInstance();
  toolRegistry.registerToolDefinition({
    name: "lookup-hours",
    description: "lookup-hours (test)",
    category: "knowledge",
    agentType: "surface",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { success: true as const, data: { opens: 8 } };
    },
  });
  agentRegistry.register(new StubAnalyzer());
  if (flow !== "request-human route") agentRegistry.register(new StubScheduler());

  const redis = createFakeRedis();
  await redis.flushall();
  const ctx: ExecutionContext = {
    db: { query: vi.fn(), connect: vi.fn() } as unknown as Pool,
    redis,
    agentRegistry,
    toolRegistry,
    agentRouter: createAgentRouter(),
  };

  let ending: RunResult["ending"];
  try {
    ending = {
      returned: await handleExecution(
        {
          execution_id: EXECUTION_ID,
          execution_token: TOKEN,
          organization_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b",
          messages: [{ role: "user", content: "When do you open?" }],
        },
        ctx,
        { attempt: 2 },
      ),
    };
  } catch (err) {
    const e = err as Error;
    ending = { threw: e.constructor.name, name: e.name, message: e.message };
  }
  // Let background sends and timers that fire at once settle before comparing.
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { log: state.log, ending };
}

const FAILING_MODES: Mode[] = [
  "creation throws",
  "every method throws",
  "close rejects",
  "send rejects",
  "send throws synchronously",
  "send never answers",
];

describe("a failing trace recorder does not change the execution", () => {
  beforeEach(() => {
    gatewayMock.createLLMGateway.mockReset();
    routerMock.strategyRouter.build.mockReset();
  });

  describe.each<Flow>(["answer", "request-human route", "terminal error", "transient error"])(
    "%s",
    (flow) => {
      it.each(FAILING_MODES)(
        "same callbacks and same ending when the recorder %s",
        async (mode) => {
          const reference = await run(flow, "noop");
          const observed = await run(flow, mode);

          expect(observed).toEqual(reference);
        },
      );
    },
  );

  it("the reference runs are the flows they claim to be", async () => {
    const answer = await run("answer", "noop");
    expect(answer.ending).toEqual({ returned: undefined });
    expect(answer.log.map((c) => c[0])).toEqual(["updateStatus", "sendComplete"]);
    expect(answer.log[0]).toEqual(["updateStatus", EXECUTION_ID, TOKEN, "running", { attempt: 2 }]);
    expect(answer.log[1]?.[3]).toMatchObject({ response_text: "We open at 8.", strategy: "react" });

    const human = await run("request-human route", "noop");
    expect(human.log[1]?.[3]).toMatchObject({ strategy: "request-human" });

    const terminal = await run("terminal error", "noop");
    expect(terminal.ending).toEqual({ returned: undefined });
    expect(terminal.log[1]?.[3]).toMatchObject({ strategy: "failed" });

    const transient = await run("transient error", "noop");
    expect(transient.ending).toMatchObject({ threw: "Error", message: "upstream unavailable" });
    expect(transient.log[1]?.[3]).toMatchObject({ strategy: "failed" });
  });
});
