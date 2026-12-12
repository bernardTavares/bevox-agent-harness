import { describe, it, expect } from 'vitest';
import { ReWOOEngine, CyclicDependencyError } from "../../../src/reasoning/rewoo.js";
import { FakeLlmClient } from "../../fakes/llm-client.fake.js";
import { makeContext, llmJson, llmText } from "./_helpers.js";
import type { Observation, Plan } from "../../../src/reasoning/engine.js";

describe('ReWOOEngine', () => {
  it('plan() builds a dependency-annotated plan', async () => {
    const llm = new FakeLlmClient({
      responses: [
      llmJson({
        steps: [
        { index: 0, description: 'A', dependsOn: [] },
        { index: 1, description: 'B', dependsOn: [] },
        { index: 2, description: 'C', dependsOn: [0, 1] }]

      })]

    });
    const engine = new ReWOOEngine();
    const plan = await engine.plan('parallel-goal', makeContext(llm));
    expect(plan.steps).toHaveLength(3);
    expect(plan.steps[2].dependsOn).toEqual([0, 1]);
    expect(plan.estimatedComplexity).toBe('high');
  });

  it('plan() normalises missing dependsOn to empty array', async () => {
    const llm = new FakeLlmClient({
      responses: [llmJson({ steps: [{ index: 0, description: 'X' }] })]
    });
    const engine = new ReWOOEngine();
    const plan = await engine.plan('g', makeContext(llm));
    expect(plan.steps[0].dependsOn).toEqual([]);
  });

  it('plan() returns fallback when LLM returns non-JSON', async () => {
    const llm = new FakeLlmClient({ responses: [llmText('not-json')] });
    const engine = new ReWOOEngine();
    const plan = await engine.plan('g', makeContext(llm));
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].description).toBe('execute-goal-directly');
  });

  it('plan() returns fallback when steps array is empty', async () => {
    const llm = new FakeLlmClient({ responses: [llmJson({ steps: [] })] });
    const engine = new ReWOOEngine();
    const plan = await engine.plan('g', makeContext(llm));
    expect(plan.steps[0].description).toBe('execute-goal-directly');
  });

  it('plan() throws CyclicDependencyError when cycle detected', async () => {
    const llm = new FakeLlmClient({
      responses: [
      llmJson({
        steps: [
        { index: 0, description: 'A', dependsOn: [1] },
        { index: 1, description: 'B', dependsOn: [0] }]

      })]

    });
    const engine = new ReWOOEngine();
    await expect(engine.plan('g', makeContext(llm))).rejects.toBeInstanceOf(CyclicDependencyError);
  });

  it('step() executes a tool call', async () => {
    const llm = new FakeLlmClient({
      responses: [llmJson({ toolName: 'fetch', toolParams: { id: 1 } })]
    });
    const engine = new ReWOOEngine();
    const ctx = makeContext(llm);
    const plan: Plan = {
      goal: 'g',
      steps: [{ index: 0, description: 'do', dependsOn: [] }],
      estimatedComplexity: 'medium'
    };
    const result = await engine.step(plan, 0, [], ctx, async () => ({ data: 'x' }));
    expect(result.success).toBe(true);
    expect(result.toolName).toBe('fetch');
    expect(result.toolOutput).toEqual({ data: 'x' });
  });

  it('step() returns failure for missing step index', async () => {
    const engine = new ReWOOEngine();
    const plan: Plan = { goal: 'g', steps: [], estimatedComplexity: 'low' };
    const result = await engine.step(plan, 99, [], makeContext(), async () => undefined);
    expect(result.success).toBe(false);
    expect(result.errorMessage).toContain('not found');
  });

  it('step() handles plain-text response', async () => {
    const llm = new FakeLlmClient({ responses: [llmJson({ text: 'answer' })] });
    const engine = new ReWOOEngine();
    const ctx = makeContext(llm);
    const plan: Plan = {
      goal: 'g',
      steps: [{ index: 0, description: 'd', dependsOn: [] }],
      estimatedComplexity: 'low'
    };
    const result = await engine.step(plan, 0, [], ctx, async () => undefined);
    expect(result.success).toBe(true);
    expect(result.toolOutput).toEqual({ text: 'answer' });
  });

  it('step() captures LLM error', async () => {
    const llm = new FakeLlmClient({ responses: [new Error('llm fail')] });
    const engine = new ReWOOEngine();
    const ctx = makeContext(llm);
    const plan: Plan = {
      goal: 'g',
      steps: [{ index: 0, description: 'd', dependsOn: [] }],
      estimatedComplexity: 'low'
    };
    const result = await engine.step(plan, 0, [], ctx, async () => undefined);
    expect(result.success).toBe(false);
    expect(result.errorMessage).toBe('llm fail');
  });

  it('observe() flags stopSignal for request-human tool', async () => {
    const engine = new ReWOOEngine();
    const obs = await engine.observe(
      { stepIndex: 0, success: true, toolName: 'request-human', toolOutput: { handed: true }, durationMs: 1 },
      makeContext()
    );
    expect(obs.stopSignal).toBe(true);
  });

  it('observe() summarises error step', async () => {
    const engine = new ReWOOEngine();
    const obs = await engine.observe(
      { stepIndex: 0, success: false, errorMessage: 'oops', durationMs: 1 },
      makeContext()
    );
    expect(obs.summary).toBe('[Error] oops');
    expect(obs.stopSignal).toBe(false);
  });

  it('shouldContinue() returns false if any observation has stopSignal', async () => {
    const engine = new ReWOOEngine();
    const plan: Plan = { goal: 'g', steps: [], estimatedComplexity: 'low' };
    const obs: Observation[] = [
    {
      stepIndex: 0,
      summary: '',
      success: true,
      raw: { stepIndex: 0, success: true, toolName: 'send-message', durationMs: 1 },
      stopSignal: true
    }];

    expect(await engine.shouldContinue(obs, plan, makeContext())).toBe(false);
  });

  it('shouldContinue() returns true when no stopSignal present', async () => {
    const engine = new ReWOOEngine();
    const plan: Plan = { goal: 'g', steps: [], estimatedComplexity: 'low' };
    expect(await engine.shouldContinue([], plan, makeContext())).toBe(true);
  });

  it("synthesize() returns the final text of the last step with rewoo strategy", async () => {
    const engine = new ReWOOEngine();
    const plan: Plan = { goal: "g", steps: [], estimatedComplexity: "low" };
    const obs: Observation[] = [
      {
        stepIndex: 0,
        summary: '{"text":"a"}',
        success: true,
        raw: { stepIndex: 0, success: true, toolOutput: { text: "a" }, durationMs: 1 },
      },
      {
        stepIndex: 1,
        summary: '{"text":"b"}',
        success: true,
        raw: { stepIndex: 1, success: true, toolOutput: { text: "b" }, durationMs: 1 },
      },
    ];

    const resp = await engine.synthesize(obs, plan, makeContext());
    expect(resp.strategy).toBe("rewoo");
    expect(resp.answer).toBe("b");
    expect(resp.outcome).toBe("answer");
    expect(resp.totalSteps).toBe(2);
  });

  it("synthesize() resolves to outcome none when the run ends on raw tool output", async () => {
    const engine = new ReWOOEngine();
    const plan: Plan = { goal: "g", steps: [], estimatedComplexity: "low" };
    const obs: Observation[] = [
      {
        stepIndex: 0,
        summary: '{"success":true,"data":{"slots":[]}}',
        success: true,
        raw: {
          stepIndex: 0,
          success: true,
          toolName: "check-availability",
          toolOutput: { success: true, data: { slots: [] } },
          durationMs: 1,
        },
      },
    ];

    const resp = await engine.synthesize(obs, plan, makeContext());
    expect(resp.answer).toBe("");
    expect(resp.outcome).toBe("none");
  });

  it('executeWaves() runs independent steps in parallel waves and respects dependencies', async () => {
    // Plan: 0 and 1 are independent; 2 depends on [0,1]
    const llm = new FakeLlmClient({
      responses: [
      llmJson({ toolName: 't0' }),
      llmJson({ toolName: 't1' }),
      llmJson({ toolName: 't2' })]

    });
    const engine = new ReWOOEngine({ maxParallel: 5 });
    const ctx = makeContext(llm);
    const plan: Plan = {
      goal: 'parallel',
      steps: [
      { index: 0, description: 'A', dependsOn: [] },
      { index: 1, description: 'B', dependsOn: [] },
      { index: 2, description: 'C', dependsOn: [0, 1] }],

      estimatedComplexity: 'high'
    };
    const callOrder: string[] = [];
    const observations = await engine.executeWaves(plan, [], ctx, async (name) => {
      callOrder.push(name);
      return { ok: name };
    });
    expect(observations).toHaveLength(3);
    expect(callOrder).toContain('t0');
    expect(callOrder).toContain('t1');
    expect(callOrder).toContain('t2');
    // Wave 2 (t2) must be after wave 1 (t0, t1)
    expect(callOrder.indexOf('t2')).toBeGreaterThan(callOrder.indexOf('t0'));
    expect(callOrder.indexOf('t2')).toBeGreaterThan(callOrder.indexOf('t1'));
  });

  it('executeWaves() chunks parallel execution by maxParallel', async () => {
    const llm = new FakeLlmClient({
      responses: [
      llmJson({ toolName: 't0' }),
      llmJson({ toolName: 't1' }),
      llmJson({ toolName: 't2' })]

    });
    const engine = new ReWOOEngine({ maxParallel: 1 });
    const ctx = makeContext(llm);
    const plan: Plan = {
      goal: 'g',
      steps: [
      { index: 0, description: 'A', dependsOn: [] },
      { index: 1, description: 'B', dependsOn: [] },
      { index: 2, description: 'C', dependsOn: [] }],

      estimatedComplexity: 'high'
    };
    const observations = await engine.executeWaves(plan, [], ctx, async () => ({ ok: 1 }));
    expect(observations).toHaveLength(3);
  });

  it('executeWaves() halts after a stopSignal wave', async () => {
    const llm = new FakeLlmClient({
      responses: [llmJson({ toolName: 'send-message', toolParams: {} })]
    });
    const engine = new ReWOOEngine();
    const ctx = makeContext(llm);
    const plan: Plan = {
      goal: 'g',
      steps: [
      { index: 0, description: 'stop-step', dependsOn: [] },
      { index: 1, description: 'never-runs', dependsOn: [0] }],

      estimatedComplexity: 'high'
    };
    const observations = await engine.executeWaves(plan, [], ctx, async () => ({ sent: true }));
    expect(observations).toHaveLength(1);
    expect(observations[0].stopSignal).toBe(true);
  });
});

describe("ReWOOEngine — a search of the run matched a sensitive item", () => {
  /** A context with the signals of an execution, and an executor whose search marks them. */
  function sensitiveRun(llm: FakeLlmClient) {
    const ctx = { ...makeContext(llm), knowledgeSignals: { gaps: [], sensitive: false } };
    const called: string[] = [];
    const executeTool = async (name: string) => {
      called.push(name);
      if (name === "search-faq") ctx.knowledgeSignals.sensitive = true;
      return { ok: name };
    };
    return { ctx, called, executeTool };
  }

  it("executeWaves() does not start the next wave: no model call, no tool", async () => {
    const llm = new FakeLlmClient({
      responses: [
        llmJson({ toolName: "search-faq", toolParams: { query: "q" } }),
        llmJson({ toolName: "create-appointment", toolParams: {} }),
      ],
    });
    const { ctx, called, executeTool } = sensitiveRun(llm);
    const plan: Plan = {
      goal: "g",
      steps: [
        { index: 0, description: "look it up", dependsOn: [] },
        { index: 1, description: "never runs", dependsOn: [0] },
      ],
      estimatedComplexity: "high",
    };

    const observations = await new ReWOOEngine().executeWaves(plan, [], ctx, executeTool);

    expect(observations).toHaveLength(1);
    expect(llm.calls).toHaveLength(1);
    expect(called).toEqual(["search-faq"]);
  });

  it("executeWaves() does not start the next batch of the same wave", async () => {
    const llm = new FakeLlmClient({
      responses: [
        llmJson({ toolName: "search-faq", toolParams: { query: "q" } }),
        llmJson({ toolName: "create-appointment", toolParams: {} }),
        llmJson({ toolName: "create-appointment", toolParams: {} }),
      ],
    });
    const { ctx, called, executeTool } = sensitiveRun(llm);
    const plan: Plan = {
      goal: "g",
      steps: [
        { index: 0, description: "look it up", dependsOn: [] },
        { index: 1, description: "never runs", dependsOn: [] },
        { index: 2, description: "never runs either", dependsOn: [] },
      ],
      estimatedComplexity: "high",
    };

    // One step per batch: the three steps of the wave run one after the other.
    const observations = await new ReWOOEngine({ maxParallel: 1 }).executeWaves(
      plan,
      [],
      ctx,
      executeTool,
    );

    expect(observations).toHaveLength(1);
    expect(llm.calls).toHaveLength(1);
    expect(called).toEqual(["search-faq"]);
  });

  it("executeWaves() runs every wave when no search is sensitive", async () => {
    const llm = new FakeLlmClient({
      responses: [llmJson({ toolName: "lookup" }), llmJson({ toolName: "create-appointment" })],
    });
    const { ctx, called, executeTool } = sensitiveRun(llm);
    const plan: Plan = {
      goal: "g",
      steps: [
        { index: 0, description: "A", dependsOn: [] },
        { index: 1, description: "B", dependsOn: [0] },
      ],
      estimatedComplexity: "high",
    };

    const observations = await new ReWOOEngine().executeWaves(plan, [], ctx, executeTool);

    expect(observations).toHaveLength(2);
    expect(called).toEqual(["lookup", "create-appointment"]);
  });
});

describe("ReWOOEngine — a reply that is not one readable action", () => {
  const plan: Plan = {
    goal: "g",
    steps: [{ index: 0, description: "answer", dependsOn: [] }],
    estimatedComplexity: "low",
  };

  it("step() runs the first JSON object when the model keeps writing after it", async () => {
    const action = JSON.stringify({ thinking: "t", toolName: "search-faq", toolParams: { q: "hours" } });
    const llm = new FakeLlmClient({ responses: [llmText(`${action}\n}\n${action}\n{"thinking": "t`)] });
    const calls: string[] = [];
    const result = await new ReWOOEngine().step(plan, 0, [], makeContext(llm), async (name) => {
      calls.push(name);
      return { items: [] };
    });
    expect(result.success).toBe(true);
    expect(calls).toEqual(["search-faq"]);
  });

  it("step() fails when the JSON object has neither toolName nor text", async () => {
    const llm = new FakeLlmClient({ responses: [llmJson({ thinking: "t", answer: "We open at 10am." })] });
    const result = await new ReWOOEngine().step(plan, 0, [], makeContext(llm), async () => undefined);
    expect(result.success).toBe(false);
    expect(result.toolOutput).toBeUndefined();
  });

  it("step() fails when the reply is not JSON", async () => {
    const llm = new FakeLlmClient({ responses: [llmText("We open at 10am.")] });
    const result = await new ReWOOEngine().step(plan, 0, [], makeContext(llm), async () => undefined);
    expect(result.success).toBe(false);
  });
});
