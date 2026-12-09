/**
 * The execution handler wires the model routing: the LLM client it hands to
 * agents and engines sends a routed role to a gateway created for that model,
 * and every gateway of the execution reports usage to the same accumulators.
 */
import type { Pool } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FakeLLMGateway } from "../../fakes/llm-gateway.fake.js";
import { createFakeRedis } from "../../fakes/redis.fake.js";
import {
  StubMessageAnalyzer,
  StubSurfaceAgent,
  basePayload,
  freshRegistries,
} from "../../helpers/invariant-harness.js";

// Hoisted mocks stay inline: see the header of tests/helpers/invariant-harness.ts.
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
  }) => ({
    response_text: opts.responseText,
    sentiment: opts.sentiment ?? "neutral",
    strategy: opts.strategy ?? "direct",
    usage: opts.usage ?? { prompt_tokens: 0, completion_tokens: 0 },
  }),
}));

const gatewayMock = vi.hoisted(() => ({
  createLLMGateway: vi.fn(),
}));

const routerMock = vi.hoisted(() => ({
  strategyRouter: { build: vi.fn() },
}));

const routingMock = vi.hoisted(() => ({
  routing: {} as Record<string, unknown>,
}));

vi.mock("../../../src/integration/bevox-callback", () => callbackMock);
vi.mock("../../../src/integration/llm-gateway", async () => {
  const actual = await vi.importActual<typeof import("../../../src/integration/llm-gateway")>(
    "../../../src/integration/llm-gateway",
  );
  return { ...actual, createLLMGateway: gatewayMock.createLLMGateway };
});
vi.mock("../../../src/reasoning/strategy-router", () => ({
  strategyRouter: routerMock.strategyRouter,
}));
vi.mock("../../../src/integration/llm/model-routing", async () => {
  const actual = await vi.importActual<
    typeof import("../../../src/integration/llm/model-routing")
  >("../../../src/integration/llm/model-routing");
  return { ...actual, getModelRouting: () => routingMock.routing };
});

import type { AgentExecutionContext } from "../../../src/agents/execution-context.js";
import type { AgentRegistry } from "../../../src/agents/registry.js";
import { UsageDecorator, type UsageCallback } from "../../../src/integration/llm/usage-decorator.js";
import { createAgentRouter } from "../../../src/runtime/agent-router.js";
import { handleExecution, type ExecutionContext } from "../../../src/runtime/execution-handler.js";
import type { UnifiedToolRegistry } from "../../../src/tools/unified-registry.js";

const STRONG = "openai/vendor/strong-model";
const DEFAULT_KEY = "(default)";

describe("handleExecution — model routing", () => {
  let redis: ReturnType<typeof createFakeRedis>;
  let db: Pool;
  let agentRegistry: AgentRegistry;
  let toolRegistry: UnifiedToolRegistry;
  /** One fake per gateway the handler asked for, keyed by its model. */
  let gateways: Map<string, FakeLLMGateway>;

  beforeEach(async () => {
    callbackMock.sendComplete.mockClear();
    routingMock.routing = {};
    gateways = new Map();

    gatewayMock.createLLMGateway.mockReset();
    gatewayMock.createLLMGateway.mockImplementation(
      (config: { default_model?: string }, options?: { onUsage?: UsageCallback }) => {
        const key = config.default_model ?? DEFAULT_KEY;
        const fake = new FakeLLMGateway({
          defaultResponse: {
            content: "ok",
            tool_calls: [],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            model: key,
            provider: "fake",
            latency_ms: 1,
          },
        });
        gateways.set(key, fake);
        // Usage is reported the way the real factory does it.
        return options?.onUsage ? new UsageDecorator(fake, options.onUsage) : fake;
      },
    );

    // An engine whose single step makes a planning call and an execution call.
    routerMock.strategyRouter.build.mockReset();
    routerMock.strategyRouter.build.mockImplementation(() => {
      let stepped = false;
      return {
        strategy: "direct" as const,
        async plan() {
          return { goal: "g", steps: [], estimatedComplexity: "low" as const };
        },
        async step(_plan: unknown, _index: number, _tools: unknown, context: AgentExecutionContext) {
          stepped = true;
          await context.llmClient.complete({
            model: "m",
            role: "plan",
            system: "S",
            user: "U",
            maxTokens: 1024,
          });
          await context.llmClient.complete({
            model: "m",
            role: "execute",
            system: "S",
            user: "U",
            maxTokens: 1024,
          });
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

    const r = freshRegistries();
    agentRegistry = r.agentRegistry;
    toolRegistry = r.toolRegistry;
    agentRegistry.register(new StubMessageAnalyzer());
    agentRegistry.register(new StubSurfaceAgent());
  });

  function ctx(): ExecutionContext {
    return { db, redis, agentRegistry, toolRegistry, agentRouter: createAgentRouter() };
  }

  function completedUsage(): { prompt_tokens: number; completion_tokens: number } {
    const payload = callbackMock.sendComplete.mock.calls[0]?.[2] as {
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    return payload.usage;
  }

  it("sends a routed role to a gateway created for its model", async () => {
    routingMock.routing = {
      plan: { model: STRONG, reasoning_effort: "high", max_tokens: 8000 },
    };

    await handleExecution(basePayload(), ctx());

    expect(callbackMock.sendComplete).toHaveBeenCalledOnce();
    const requested = gatewayMock.createLLMGateway.mock.calls.map(
      (call) => (call[0] as { default_model?: string }).default_model,
    );
    expect(requested).toEqual([undefined, STRONG]);

    const routed = gateways.get(STRONG)!.calls;
    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({
      maxTokens: 8000,
      reasoningEffort: "high",
      meta: { purpose: "plan" },
    });

    const unrouted = gateways.get(DEFAULT_KEY)!.calls;
    expect(unrouted).toHaveLength(1);
    expect(unrouted[0]).toMatchObject({ maxTokens: 1024, meta: { purpose: "execute" } });
    expect(unrouted[0]).not.toHaveProperty("reasoningEffort");
  });

  it("adds the usage of every gateway to the execution's total", async () => {
    routingMock.routing = { plan: { model: STRONG } };

    await handleExecution(basePayload(), ctx());

    expect(completedUsage()).toEqual({ prompt_tokens: 20, completion_tokens: 10 });
  });

  it("with no routing, uses the single gateway of the execution", async () => {
    await handleExecution(basePayload(), ctx());

    expect(gatewayMock.createLLMGateway).toHaveBeenCalledTimes(1);
    expect(gateways.get(DEFAULT_KEY)!.calls).toHaveLength(2);
    expect(completedUsage()).toEqual({ prompt_tokens: 20, completion_tokens: 10 });
  });
});
