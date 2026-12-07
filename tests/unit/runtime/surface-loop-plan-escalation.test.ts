/**
 * ReAct → Plan-and-Execute escalation in the surface loop.
 *
 * Crossing the step threshold swaps the engine and asks the new one for a
 * plan. That plan has to run. The observations made before the swap stay in
 * the result for the final synthesis, but they are not steps of the new plan,
 * and the strategy that is already running is not escalated to again.
 */
import { describe, expect, it } from "vitest";

import type {
  AgentExecutionContext,
  LlmClient,
  LlmCompletionRequest,
  LlmCompletionResponse,
} from "../../../src/agents/execution-context.js";
import type { AgentDefinition } from "../../../src/agents/types.js";
import type { ToolExecutor } from "../../../src/reasoning/engine.js";
import { runSurfaceAgentLoop } from "../../../src/runtime/execution-handler.js";

type Call = "react.step" | "plan" | "plan.step" | "plan.divergence" | "other";

function callOf(req: LlmCompletionRequest): Call {
  if (req.system.startsWith("You are an autonomous agent")) return "react.step";
  if (req.system.startsWith("You are a planning assistant")) return "plan";
  if (req.system.startsWith("You are executing step")) return "plan.step";
  if (req.system.startsWith("You are a divergence scorer")) return "plan.divergence";
  return "other";
}

/**
 * Answers by kind of call. A step calls a tool while `toolCalls` lasts and
 * then gives the final text; the planner returns `planSteps` steps.
 */
class ScriptedLlm implements LlmClient {
  readonly calls: Call[] = [];

  constructor(
    private toolCalls: number,
    private readonly planSteps: number,
  ) {}

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const call = callOf(req);
    this.calls.push(call);
    let body: unknown = {};
    if (call === "react.step" || call === "plan.step") {
      if (this.toolCalls > 0) {
        this.toolCalls -= 1;
        body = { thinking: "t", toolName: "read-calendar", toolParams: {} };
      } else {
        body = { thinking: "t", text: "final answer" };
      }
    } else if (call === "plan") {
      body = {
        steps: Array.from({ length: this.planSteps }, (_, i) => ({
          index: i,
          description: `step ${i}`,
        })),
      };
    } else if (call === "plan.divergence") {
      body = { score: 0 };
    }
    return {
      content: JSON.stringify(body),
      model: "fake-model",
      promptTokens: 1,
      completionTokens: 1,
    };
  }
}

function makeContext(llm: LlmClient): AgentExecutionContext {
  const noop = () => {};
  return {
    executionId: "exec-escalation",
    organizationId: "org-1",
    conversationKey: "conv-1",
    db: {} as never,
    logger: { info: noop, debug: noop, warn: noop, error: noop, child: () => ({}) } as never,
    llmClient: llm,
    accountConfig: { llmModel: "fake-model" },
    systemPrompt: "DOCTRINE",
  };
}

// ReAct that escalates to Plan-and-Execute after 3 steps, like the scheduler.
// ReWOO is kept out (parallelThreshold 99) and there is no reflexion wrapper.
const agent: AgentDefinition = {
  name: "escalating-react",
  type: "surface",
  description: "react that escalates to plan-execute",
  reasoning: {
    default: "react",
    escalation: { stepThreshold: 3, escalateTo: "plan-execute", parallelThreshold: 99 },
  },
  permissions: { required: [], denied: [] },
};

const toolOk: ToolExecutor = async () => ({ success: true, data: {} });

describe("runSurfaceAgentLoop — ReAct escalating to Plan-and-Execute", () => {
  it("runs the plan it asked for", async () => {
    // Four tool calls in ReAct, one more in the plan, then the answer.
    const llm = new ScriptedLlm(5, 2);

    const result = await runSurfaceAgentLoop(agent, "goal", makeContext(llm), [], toolOk);

    expect(llm.calls).toEqual([
      "react.step",
      "react.step",
      "react.step",
      "react.step",
      "plan",
      "plan.step",
      "plan.divergence",
      "plan.step",
      "plan.divergence",
    ]);
    expect(result.escalationChain).toEqual(["react", "plan-execute"]);
    expect(result.observations).toHaveLength(6);
    expect(result.observations.at(-1)?.raw.toolOutput).toEqual({ text: "final answer" });
  });

  it("does not ask for a plan when the step that crossed the threshold ended the run", async () => {
    // Three tool calls, and the fourth step is already the final answer.
    const llm = new ScriptedLlm(3, 2);

    const result = await runSurfaceAgentLoop(agent, "goal", makeContext(llm), [], toolOk);

    expect(llm.calls).toEqual(["react.step", "react.step", "react.step", "react.step"]);
    expect(result.escalationChain).toEqual(["react"]);
    expect(result.escalated).toBe(false);
  });

  it("plans once, not again after every step", async () => {
    const llm = new ScriptedLlm(10, 6);

    const result = await runSurfaceAgentLoop(agent, "goal", makeContext(llm), [], toolOk);

    expect(llm.calls.filter((c) => c === "plan")).toHaveLength(1);
    expect(llm.calls.filter((c) => c === "plan.step")).toHaveLength(6);
    expect(result.escalationChain).toEqual(["react", "plan-execute"]);
  });
});
