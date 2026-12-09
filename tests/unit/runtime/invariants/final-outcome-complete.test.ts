/**
 * Final-outcome invariant: what the engine's synthesize() reports as the
 * run's outcome decides the terminal /complete callback.
 *   - answer  → the engine strategy and the text
 *   - handoff → strategy "request-human", empty text, handoff_reason
 *   - none    → strategy "failed", empty text; the job is ACKed (no rethrow)
 *
 * Setup mirrors em-03-proposals-end-to-end.test.ts: the reasoning engine is
 * mocked through strategyRouter.build, so each case controls synthesize().
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Pool } from "pg";
import { createFakeRedis } from "../../../fakes/redis.fake.js";
import { FakeLLMGateway } from "../../../fakes/llm-gateway.fake.js";
import {
  StubMessageAnalyzer,
  StubSurfaceAgent,
  freshRegistries,
  basePayload,
} from "../../../helpers/invariant-harness.js";

// Hoisted mocks: see tests/helpers/invariant-harness.ts header for why these
// can't be extracted.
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

vi.mock("../../../../src/integration/bevox-callback", () => callbackMock);
vi.mock("../../../../src/integration/llm-gateway", async () => {
  const actual = await vi.importActual<
    typeof import("../../../../src/integration/llm-gateway")
  >("../../../../src/integration/llm-gateway");
  return {
    ...actual,
    createLLMGateway: gatewayMock.createLLMGateway,
  };
});
vi.mock("../../../../src/reasoning/strategy-router", () => ({
  strategyRouter: routerMock.strategyRouter,
}));

import {
  handleExecution,
  type ExecutionContext,
} from "../../../../src/runtime/execution-handler.js";
import { AgentRegistry } from "../../../../src/agents/registry.js";
import { UnifiedToolRegistry } from "../../../../src/tools/unified-registry.js";
import { createAgentRouter } from "../../../../src/runtime/agent-router.js";
import type { AgentResponse } from "../../../../src/reasoning/engine.js";

type SentPayload = {
  response_text: string;
  strategy: string;
  handoff_reason?: string;
};

describe("final-outcome invariant — synthesize() outcome decides the /complete callback", () => {
  let redis: ReturnType<typeof createFakeRedis>;
  let db: Pool;
  let agentRegistry: AgentRegistry;
  let toolRegistry: UnifiedToolRegistry;
  let synthesized: AgentResponse;

  beforeEach(async () => {
    callbackMock.updateStatus.mockClear();
    callbackMock.sendComplete.mockClear();
    gatewayMock.createLLMGateway.mockReset();

    gatewayMock.createLLMGateway.mockReturnValue(
      new FakeLLMGateway({
        defaultResponse: {
          content: "ok",
          tool_calls: [],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          model: "fake-model",
          provider: "fake",
          latency_ms: 1,
        },
      }),
    );

    routerMock.strategyRouter.build.mockReset();
    routerMock.strategyRouter.build.mockImplementation(() => {
      let stepped = false;
      return {
        strategy: "react" as const,
        async plan() {
          return { goal: "g", steps: [], estimatedComplexity: "low" as const };
        },
        async step() {
          stepped = true;
          return { stepIndex: 0, success: true, durationMs: 1 };
        },
        async observe(sr: { stepIndex: number; success: boolean; durationMs: number }) {
          return { stepIndex: 0, summary: "ok", success: true, raw: sr, stopSignal: true };
        },
        async shouldContinue() {
          return !stepped;
        },
        async synthesize() {
          return synthesized;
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
    agentRegistry.register(new StubSurfaceAgent([]));
  });

  function ctx(): ExecutionContext {
    return {
      db,
      redis,
      agentRegistry,
      toolRegistry,
      agentRouter: createAgentRouter(),
    };
  }

  function response(over: Partial<AgentResponse>): AgentResponse {
    return {
      answer: "",
      observations: [],
      totalSteps: 1,
      strategy: "react",
      escalated: false,
      retriesUsed: 0,
      ...over,
    };
  }

  function sentPayload(): SentPayload {
    // sendComplete(executionId, token, payload, idempotencyKey)
    return callbackMock.sendComplete.mock.calls[0]?.[2] as SentPayload;
  }

  it("answer → the engine strategy and the text", async () => {
    synthesized = response({ answer: "We open at 10am.", outcome: "answer" });

    await handleExecution(basePayload(), ctx());

    expect(callbackMock.sendComplete).toHaveBeenCalledTimes(1);
    expect(sentPayload().strategy).toBe("react");
    expect(sentPayload().response_text).toBe("We open at 10am.");
    expect(sentPayload().handoff_reason).toBeUndefined();
  });

  it("handoff → request-human with the agent's reason and an empty text", async () => {
    synthesized = response({ outcome: "handoff", handoffReason: "wants a person" });

    await handleExecution(basePayload(), ctx());

    expect(callbackMock.sendComplete).toHaveBeenCalledTimes(1);
    expect(sentPayload().strategy).toBe("request-human");
    expect(sentPayload().response_text).toBe("");
    expect(sentPayload().handoff_reason).toBe("wants a person");
  });

  it("none → a single /complete(failed) and the job is ACKed", async () => {
    synthesized = response({ outcome: "none" });

    // Resolves: no rethrow, so BullMQ does not retry a run that produced nothing.
    await expect(handleExecution(basePayload(), ctx())).resolves.toBeUndefined();

    expect(callbackMock.sendComplete).toHaveBeenCalledTimes(1);
    expect(sentPayload().strategy).toBe("failed");
    expect(sentPayload().response_text).toBe("");
  });

  it("the idempotency key differs between answer, handoff and failed", async () => {
    const keys: string[] = [];
    for (const over of [
      { answer: "hi", outcome: "answer" as const },
      { outcome: "handoff" as const, handoffReason: "r" },
      { outcome: "none" as const },
    ]) {
      callbackMock.sendComplete.mockClear();
      await redis.flushall();
      synthesized = response(over);
      await handleExecution(basePayload(), ctx());
      keys.push(callbackMock.sendComplete.mock.calls[0]?.[3] as string);
    }
    expect(new Set(keys).size).toBe(3);
  });
});
