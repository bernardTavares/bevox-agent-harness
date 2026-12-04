/**
 * An engine that asks the model to call a tool must show the tool's
 * parameters. With only the name and the description, the model cannot know
 * the parameter names or which are required, and calls the tool with guesses:
 * a real model called request-human with empty params, the tool refused the
 * call and the run ended with no usable answer.
 */
import { describe, expect, it } from "vitest";

import type { Plan, ToolExecutor } from "../../../src/reasoning/engine.js";
import { PlanExecuteEngine } from "../../../src/reasoning/plan-execute.js";
import { ReactEngine } from "../../../src/reasoning/react.js";
import { ReWOOEngine } from "../../../src/reasoning/rewoo.js";
import type { ToolDefinition } from "../../../src/tools/types.js";
import { FakeLlmClient } from "../../fakes/llm-client.fake.js";

import { llmJson, makeContext } from "./_helpers.js";

const requestHuman: ToolDefinition = {
  name: "request-human",
  description: "Transfer the conversation to a human agent.",
  category: "messaging",
  agentType: "surface",
  parameters: {
    type: "object",
    required: ["reason"],
    properties: { reason: { type: "string", description: "Why the transfer is needed" } },
  },
  execute: async () => ({ success: true }),
};

const SCHEMA = JSON.stringify(requestHuman.parameters);

const noTool: ToolExecutor = async () => undefined;

function onePlan(): Plan {
  return {
    goal: "goal",
    steps: [{ index: 0, description: "do it", dependsOn: [] }],
    estimatedComplexity: "low",
  };
}

function finalAnswer(): FakeLlmClient {
  return new FakeLlmClient({ responses: [llmJson({ thinking: "t", text: "done" })] });
}

describe("tool parameters in the engines' step prompt", () => {
  it("react shows the parameter schema of each tool", async () => {
    const llm = finalAnswer();
    const ctx = makeContext(llm);
    const engine = new ReactEngine();
    await engine.step(await engine.plan("goal", ctx), 0, [requestHuman], ctx, noTool);
    expect(llm.calls[0].system).toContain(SCHEMA);
  });

  it("plan-execute shows the parameter schema of each tool", async () => {
    const llm = finalAnswer();
    await new PlanExecuteEngine().step(onePlan(), 0, [requestHuman], makeContext(llm), noTool);
    expect(llm.calls[0].system).toContain(SCHEMA);
  });

  it("rewoo shows the parameter schema of each tool", async () => {
    const llm = finalAnswer();
    await new ReWOOEngine().step(onePlan(), 0, [requestHuman], makeContext(llm), noTool);
    expect(llm.calls[0].system).toContain(SCHEMA);
  });
});
