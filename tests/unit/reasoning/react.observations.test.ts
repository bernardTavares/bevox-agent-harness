/**
 * ReAct must feed the results of previous tool calls back to the model.
 *
 * Before the fix, buildUserContent ignored plan/observations and every step
 * prompt was just "Step N: continue executing the goal". After search-faq the
 * model answered without ever seeing the FAQ excerpts; results only reached
 * the model if the loop escalated to plan-execute.
 */
import { describe, expect, it } from "vitest";

import type {
  LlmClient,
  LlmCompletionRequest,
  LlmCompletionResponse,
} from "../../../src/agents/execution-context.js";
import { ReactEngine } from "../../../src/reasoning/react.js";
import { llmJson, makeContext } from "./_helpers.js";

const FAQ_EXCERPT = "Atendemos de segunda a sexta, das 9h às 18h.";

/** search-faq ToolResult as the executor returns it (success + data.results). */
const searchFaqResult = {
  success: true,
  data: {
    schema_version: 2,
    degraded: false,
    results: [{ id: "c1", chunkId: "c1", documentId: "d1", content: FAQ_EXCERPT, score: 0.91 }],
  },
};

/**
 * Fake LLM: the first `toolCalls` calls ask for search-faq; after that it
 * answers correctly ONLY if the search-faq observation is in the prompt.
 */
class FaqAwareLlm implements LlmClient {
  public calls: LlmCompletionRequest[] = [];

  constructor(private readonly toolCalls = 1) {}

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    this.calls.push(req);
    if (this.calls.length <= this.toolCalls) {
      return llmJson({
        thinking: "need the opening hours",
        toolName: "search-faq",
        toolParams: { query: "horário de atendimento" },
      });
    }
    const prompt = `${req.system ?? ""}\n${req.user ?? ""}`;
    return prompt.includes(FAQ_EXCERPT)
      ? llmJson({ thinking: "found it", text: FAQ_EXCERPT })
      : llmJson({ thinking: "no data", text: "Não tenho essa informação." });
  }
}

describe("ReactEngine — previous observations reach the next step prompt", () => {
  it("step 2 sees the search-faq result from step 1 and answers with it", async () => {
    const llm = new FaqAwareLlm();
    const ctx = makeContext(llm as never);
    const engine = new ReactEngine();
    const plan = await engine.plan("Qual o horário de atendimento?", ctx);

    const s0 = await engine.step(plan, 0, [], ctx, async () => searchFaqResult);
    expect(s0.toolName).toBe("search-faq");
    await engine.observe(s0, ctx);

    const s1 = await engine.step(plan, 1, [], ctx, async () => undefined);
    expect(s1.toolOutput).toEqual({ text: FAQ_EXCERPT });
    expect(llm.calls[1]!.user).toContain("search-faq");
  });

  it("the first step prompt is unchanged (no history yet)", async () => {
    const llm = new FaqAwareLlm();
    const ctx = makeContext(llm as never);
    const engine = new ReactEngine();
    const plan = await engine.plan("goal", ctx);
    await engine.step(plan, 0, [], ctx, async () => searchFaqResult);
    expect(llm.calls[0]!.user).toBe("Step 0: continue executing the goal. Choose the next action.");
  });

  it("truncates a huge observation to the per-observation cap", async () => {
    const llm = new FaqAwareLlm();
    const ctx = makeContext(llm as never);
    const engine = new ReactEngine({ maxObservationChars: 500 });
    const plan = await engine.plan("goal", ctx);
    const huge = { success: true, data: { results: [{ content: "x".repeat(50_000) }] } };
    await engine.step(plan, 0, [], ctx, async () => huge);
    await engine.step(plan, 1, [], ctx, async () => undefined);
    const prompt = llm.calls[1]!.user!;
    expect(prompt.length).toBeLessThan(1_500);
    expect(prompt).toContain("[truncated]");
  });

  it("keeps the most recent observations within the token budget, dropping the oldest", async () => {
    const llm = { calls: [] as LlmCompletionRequest[] };
    const client: LlmClient = {
      async complete(req) {
        llm.calls.push(req);
        return llmJson({ toolName: "search-faq", toolParams: { query: `q${llm.calls.length}` } });
      },
    };
    const ctx = makeContext(client as never);
    const engine = new ReactEngine({ historyTokenBudget: 200, maxObservationChars: 400 });
    const plan = await engine.plan("goal", ctx);
    for (let i = 0; i < 8; i++) {
      await engine.step(plan, i, [], ctx, async () => ({
        success: true,
        data: { marker: `obs-${i}`, filler: "y".repeat(300) },
      }));
    }
    const lastPrompt = llm.calls[7]!.user!;
    expect(lastPrompt).toContain("obs-6"); // most recent prior step kept
    expect(lastPrompt).not.toContain("obs-0"); // oldest dropped
    expect(lastPrompt).toMatch(/earlier step\(s\) omitted/);
  });

  it("a retried step (same index, e.g. Reflexion) replaces its entry instead of duplicating it", async () => {
    const llm = new FaqAwareLlm(2); // the retry of step 0 asks for search-faq again
    const ctx = makeContext(llm as never);
    const engine = new ReactEngine();
    const plan = await engine.plan("goal", ctx);
    await engine.step(plan, 0, [], ctx, async () => {
      throw new Error("db down");
    });
    await engine.step(plan, 0, [], ctx, async () => searchFaqResult); // retry
    await engine.step(plan, 1, [], ctx, async () => undefined);
    const prompt = llm.calls[llm.calls.length - 1]!.user!;
    expect(prompt.match(/\[step 0\]/g)).toHaveLength(1);
    expect(prompt).toContain(FAQ_EXCERPT);
    expect(prompt).not.toContain("db down");
  });

  it("plan() starts a fresh transcript (no carry-over between runs)", async () => {
    const llm = new FaqAwareLlm();
    const ctx = makeContext(llm as never);
    const engine = new ReactEngine();
    const plan1 = await engine.plan("first", ctx);
    await engine.step(plan1, 0, [], ctx, async () => searchFaqResult);
    const plan2 = await engine.plan("second", ctx);
    await engine.step(plan2, 0, [], ctx, async () => undefined);
    expect(llm.calls[1]!.user).not.toContain(FAQ_EXCERPT);
  });
});
