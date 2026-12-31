/**
 * A dispatch that leaves a policy field out must not get more autonomy than
 * one that sends it (issue #38). Driven through `handleExecution`, with a real
 * `MutationTool` behind the bridge the built-in skills use:
 *   - no `execution_mode`: the mutation becomes a proposal and never runs;
 *   - `skills: ["*"]`: every registered tool, minus the denylist;
 *   - `skills` with names and an empty tool registry: the execution fails
 *     before any model call, and the dedup key stays free for the retry.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Pool } from "pg";
import { createFakeRedis } from "../../fakes/redis.fake.js";
import { FakeLLMGateway } from "../../fakes/llm-gateway.fake.js";
import {
  StubMessageAnalyzer,
  StubSurfaceAgent,
  VALID_UUID,
  basePayload,
  freshRegistries,
} from "../../helpers/invariant-harness.js";

// Hoisted mocks: see tests/helpers/invariant-harness.ts for why these can't
// be extracted.
const callbackMock = vi.hoisted(() => ({
  updateStatus: vi.fn().mockResolvedValue(undefined),
  sendComplete: vi.fn().mockResolvedValue(undefined),
  sendTraces: vi.fn().mockResolvedValue({ accepted: 0, rejected: 0 }),
  sendStream: vi.fn().mockResolvedValue(undefined),
  buildCompletePayload: (opts: { strategy?: string; proposals?: unknown[] }) => ({
    strategy: opts.strategy ?? "direct",
    proposals: opts.proposals ?? [],
  }),
}));
const gatewayMock = vi.hoisted(() => ({ createLLMGateway: vi.fn() }));
const routerMock = vi.hoisted(() => ({ strategyRouter: { build: vi.fn() } }));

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

import { handleExecution, type ExecutionContext } from "../../../src/runtime/execution-handler.js";
import type { AgentExecutionContext } from "../../../src/agents/execution-context.js";
import type { AgentRegistry } from "../../../src/agents/registry.js";
import { createAgentRouter } from "../../../src/runtime/agent-router.js";
import { MutationTool, wrapMutationTool } from "../../../src/tools/_shared/mutation-tool.js";
import type { ToolDefinition } from "../../../src/tools/types.js";
import type { UnifiedToolRegistry } from "../../../src/tools/unified-registry.js";

class SpyWaitlistAdd extends MutationTool<unknown, { id: string }> {
  readonly name = "waitlist-add";
  readonly action = "waitlist-add";
  executeCalls = 0;
  async execute(): Promise<{ id: string }> {
    this.executeCalls += 1;
    return { id: "wl-1" };
  }
}

const readOnlyTool: ToolDefinition = {
  name: "read-calendar",
  description: "stub",
  category: "calendar",
  agentType: "surface",
  parameters: { type: "object", properties: {} },
  async execute() {
    return { success: true as const, data: {} };
  },
};

describe("a dispatch that leaves a policy field out (issue #38)", () => {
  const params = { calendar_id: "cal-1", customer_name: "Ada" };
  let redis: ReturnType<typeof createFakeRedis>;
  let agentRegistry: AgentRegistry;
  let toolRegistry: UnifiedToolRegistry;
  let mutation: SpyWaitlistAdd;
  /** Names of the tools the engine was offered in its step. */
  let offered: string[];

  beforeEach(async () => {
    callbackMock.sendComplete.mockClear();
    callbackMock.updateStatus.mockClear();
    offered = [];

    gatewayMock.createLLMGateway.mockReset();
    gatewayMock.createLLMGateway.mockReturnValue(new FakeLLMGateway());

    // One step that calls the mutation through the runtime's own executor.
    routerMock.strategyRouter.build.mockReset();
    routerMock.strategyRouter.build.mockImplementation(() => {
      let stepped = false;
      return {
        strategy: "direct" as const,
        plan: async () => ({ goal: "g", steps: [], estimatedComplexity: "low" as const }),
        async step(
          _plan: unknown,
          _idx: number,
          tools: ToolDefinition[],
          context: AgentExecutionContext,
          executeTool: (n: string, p: unknown, c: AgentExecutionContext) => Promise<unknown>,
        ) {
          stepped = true;
          offered = tools.map((t) => t.name).sort();
          await executeTool("waitlist-add", params, context);
          return { stepIndex: 0, success: true, durationMs: 1 };
        },
        observe: async (raw: unknown) => ({
          stepIndex: 0,
          summary: "ok",
          success: true,
          raw,
          stopSignal: true,
        }),
        shouldContinue: async () => !stepped,
        synthesize: async () => ({
          answer: "done",
          observations: [],
          totalSteps: 1,
          strategy: "direct" as const,
          escalated: false,
          retriesUsed: 0,
        }),
      };
    });

    redis = createFakeRedis();
    await redis.flushall();
    ({ agentRegistry, toolRegistry } = freshRegistries());
    agentRegistry.register(new StubMessageAnalyzer());
    agentRegistry.register(new StubSurfaceAgent());
    mutation = new SpyWaitlistAdd();
  });

  function registerTools(): void {
    toolRegistry.registerToolDefinition(
      wrapMutationTool(mutation, {
        description: "stub",
        category: "calendar",
        agentType: "surface",
        parameters: { type: "object", properties: {} },
      }),
    );
    toolRegistry.registerToolDefinition(readOnlyTool);
  }

  function ctx(): ExecutionContext {
    return {
      db: { query: vi.fn(), connect: vi.fn() } as unknown as Pool,
      redis,
      agentRegistry,
      toolRegistry,
      agentRouter: createAgentRouter(),
    };
  }

  function completed(): { strategy: string; proposals: Array<{ action: string }> } {
    expect(callbackMock.sendComplete).toHaveBeenCalledTimes(1);
    return callbackMock.sendComplete.mock.calls[0]?.[2];
  }

  describe("execution_mode", () => {
    it("absent: the mutation returns a proposal and does not run", async () => {
      registerTools();

      await handleExecution(basePayload(), ctx());

      expect(mutation.executeCalls).toBe(0);
      expect(completed().proposals).toEqual([
        expect.objectContaining({ action: "waitlist-add", params }),
      ]);
    });

    it("autonomous_supervised, sent by the caller: the mutation runs", async () => {
      registerTools();

      await handleExecution(basePayload({ execution_mode: "autonomous_supervised" }), ctx());

      expect(mutation.executeCalls).toBe(1);
      expect(completed().proposals).toEqual([]);
    });
  });

  describe("skills", () => {
    it('["*"]: every registered tool is offered', async () => {
      registerTools();

      await handleExecution(basePayload({ skills: ["*"] }), ctx());

      expect(offered).toEqual(["read-calendar", "waitlist-add"]);
    });

    it('["*"] with a denylist: the denied tool is not offered and does not run', async () => {
      registerTools();

      await handleExecution(
        basePayload({
          skills: ["*"],
          account_denied_tools: ["waitlist-add"],
          execution_mode: "autonomous_supervised",
        }),
        ctx(),
      );

      expect(offered).toEqual(["read-calendar"]);
      expect(mutation.executeCalls).toBe(0);
    });

    it("names, and no tool registered: fails before any work and can be retried", async () => {
      await expect(
        handleExecution(basePayload({ skills: ["waitlist-add"] }), ctx()),
      ).rejects.toThrow(/allowlist.*registry/i);

      expect(gatewayMock.createLLMGateway).not.toHaveBeenCalled();
      expect(callbackMock.updateStatus).not.toHaveBeenCalled();
      expect(callbackMock.sendComplete).not.toHaveBeenCalled();
      expect(await redis.get(`harness:dedup:${VALID_UUID}`)).toBeNull();
    });
  });
});
