/**
 * Every LLM call of a reasoning engine declares its role, so the model
 * routing can tell planning from execution and from evaluation.
 */
import { describe, expect, it } from "vitest";

import { DirectEngine } from "../../../src/reasoning/direct.js";
import type { Observation, Plan, ToolExecutor } from "../../../src/reasoning/engine.js";
import { PlanExecuteEngine } from "../../../src/reasoning/plan-execute.js";
import { ReactEngine } from "../../../src/reasoning/react.js";
import { ReWOOEngine } from "../../../src/reasoning/rewoo.js";
import { FakeLlmClient } from "../../fakes/llm-client.fake.js";

import { llmJson, makeContext } from "./_helpers.js";

const noTool: ToolExecutor = async () => undefined;

function onePlan(): Plan {
  return {
    goal: "goal",
    steps: [{ index: 0, description: "do it", dependsOn: [] }],
    estimatedComplexity: "low",
  };
}

function roles(llm: FakeLlmClient): Array<string | undefined> {
  return llm.calls.map((c) => c.role);
}

describe("LLM roles declared by the reasoning engines", () => {
  it("react: a step is 'reason'", async () => {
    const llm = new FakeLlmClient({ responses: [llmJson({ thinking: "t", text: "done" })] });
    const ctx = makeContext(llm);
    const engine = new ReactEngine();
    await engine.step(await engine.plan("goal", ctx), 0, [], ctx, noTool);
    expect(roles(llm)).toEqual(["reason"]);
  });

  it("direct: its single call is 'reason'", async () => {
    const llm = new FakeLlmClient();
    const ctx = makeContext(llm);
    const engine = new DirectEngine();
    await engine.step(await engine.plan("goal", ctx), 0, [], ctx, noTool);
    expect(roles(llm)).toEqual(["reason"]);
  });

  it("plan-execute: planning is 'plan'", async () => {
    const llm = new FakeLlmClient({
      responses: [llmJson({ steps: [{ index: 0, description: "do it" }] })],
    });
    await new PlanExecuteEngine().plan("goal", makeContext(llm));
    expect(roles(llm)).toEqual(["plan"]);
  });

  it("plan-execute: a step is 'execute'", async () => {
    const llm = new FakeLlmClient({ responses: [llmJson({ thinking: "t", text: "done" })] });
    await new PlanExecuteEngine().step(onePlan(), 0, [], makeContext(llm), noTool);
    expect(roles(llm)).toEqual(["execute"]);
  });

  it("plan-execute: the divergence score is 'evaluate'", async () => {
    const llm = new FakeLlmClient({ responses: [llmJson({ score: 0 })] });
    await new PlanExecuteEngine().observe(
      { stepIndex: 0, success: true, toolOutput: { text: "x" }, durationMs: 1 },
      makeContext(llm),
    );
    expect(roles(llm)).toEqual(["evaluate"]);
  });

  it("plan-execute: re-planning is 'plan'", async () => {
    const llm = new FakeLlmClient({
      responses: [llmJson({ steps: [{ index: 1, description: "revised" }] })],
    });
    const plan: Plan = {
      goal: "goal",
      steps: [
        { index: 0, description: "a" },
        { index: 1, description: "b" },
      ],
      estimatedComplexity: "low",
      generation: 0,
    };
    const diverged: Observation = {
      stepIndex: 0,
      summary: "s",
      success: true,
      raw: { stepIndex: 0, success: true, toolName: "read-calendar", durationMs: 1 },
      divergenceScore: 0.9,
      planGeneration: 0,
    };
    await new PlanExecuteEngine().shouldContinue([diverged], plan, makeContext(llm));
    expect(roles(llm)).toEqual(["plan"]);
  });

  it("rewoo: planning is 'plan'", async () => {
    const llm = new FakeLlmClient({
      responses: [llmJson({ steps: [{ index: 0, description: "do it", dependsOn: [] }] })],
    });
    await new ReWOOEngine().plan("goal", makeContext(llm));
    expect(roles(llm)).toEqual(["plan"]);
  });

  it("rewoo: a step is 'execute'", async () => {
    const llm = new FakeLlmClient({ responses: [llmJson({ thinking: "t", text: "done" })] });
    await new ReWOOEngine().step(onePlan(), 0, [], makeContext(llm), noTool);
    expect(roles(llm)).toEqual(["execute"]);
  });
});
