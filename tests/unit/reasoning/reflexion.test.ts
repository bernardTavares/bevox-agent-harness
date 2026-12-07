import { describe, it, expect } from 'vitest';
import { ReflexionWrapper } from "../../../src/reasoning/reflexion.js";
import { FakeLlmClient } from "../../fakes/llm-client.fake.js";
import { makeContext, llmJson } from "./_helpers.js";
import type {
  AgentResponse,
  Observation,
  Plan,
  ReasoningEngine,
  StepResult } from
"../../../src/reasoning/engine.js";

interface StubEngineOptions {
  stepResults?: StepResult[];
  stepThrow?: Error;
  plan?: Plan;
  synthesize?: AgentResponse;
}

function makeStubEngine(opts: StubEngineOptions = {}): ReasoningEngine & {stepCalls: number;} {
  let stepCalls = 0;
  const plan: Plan = opts.plan ?? {
    goal: 'g',
    steps: [{ index: 0, description: 's' }],
    estimatedComplexity: 'low'
  };
  const engine: ReasoningEngine & {stepCalls: number;} = {
    get stepCalls() {
      return stepCalls;
    },
    set stepCalls(v: number) {
      stepCalls = v;
    },
    strategy: 'react',
    plan: async () => plan,
    step: async () => {
      if (opts.stepThrow) throw opts.stepThrow;
      const next = opts.stepResults?.[stepCalls];
      stepCalls++;
      return (
        next ?? { stepIndex: 0, success: true, toolOutput: 'ok', durationMs: 1 });

    },
    observe: async (stepResult) => ({
      stepIndex: stepResult.stepIndex,
      summary: stepResult.errorMessage ?? 'ok',
      success: stepResult.success,
      raw: stepResult
    }),
    shouldContinue: async () => false,
    synthesize: async (): Promise<AgentResponse> =>
    opts.synthesize ?? {
      answer: 'done',
      observations: [],
      totalSteps: 0,
      strategy: 'react',
      escalated: false,
      retriesUsed: 0
    }
  } as ReasoningEngine & {stepCalls: number;};
  return engine;
}

describe('ReflexionWrapper', () => {
  it('delegates strategy to the inner engine', () => {
    const inner = makeStubEngine();
    const wrapper = new ReflexionWrapper({ inner });
    expect(wrapper.strategy).toBe('react');
  });

  it('delegates plan(), observe(), shouldContinue()', async () => {
    const inner = makeStubEngine();
    const wrapper = new ReflexionWrapper({ inner });
    const ctx = makeContext();
    const plan = await wrapper.plan('g', ctx);
    expect(plan.goal).toBe('g');
    const obs = await wrapper.observe(
      { stepIndex: 0, success: true, durationMs: 1 },
      ctx
    );
    expect(obs.success).toBe(true);
    expect(await wrapper.shouldContinue([], plan, ctx)).toBe(false);
  });

  it('returns inner step result unchanged on success', async () => {
    const inner = makeStubEngine({
      stepResults: [{ stepIndex: 0, success: true, toolOutput: 'ok', durationMs: 1 }]
    });
    const wrapper = new ReflexionWrapper({ inner });
    const plan = await wrapper.plan('g', makeContext());
    const result = await wrapper.step(plan, 0, [], makeContext(), async () => undefined);
    expect(result.success).toBe(true);
    expect(inner.stepCalls).toBe(1);
  });

  it('retries on failure and succeeds within maxRetries', async () => {
    const inner = makeStubEngine({
      stepResults: [
      { stepIndex: 0, success: false, errorMessage: 'fail-1', durationMs: 1 },
      { stepIndex: 0, success: true, toolOutput: 'recovered', durationMs: 1 }]

    });
    const ctx = makeContext();
    const wrapper = new ReflexionWrapper({ inner, maxRetries: 2 });
    const plan = await wrapper.plan('g', ctx);
    const result = await wrapper.step(plan, 0, [], ctx, async () => undefined);
    expect(result.success).toBe(true);
    expect(inner.stepCalls).toBe(2);
    const synth = await wrapper.synthesize([], plan, ctx);
    expect(synth.retriesUsed).toBe(1);
  });

  it('exhausts retries and returns final wrapped failure', async () => {
    const inner = makeStubEngine({
      stepResults: [
      { stepIndex: 0, success: false, errorMessage: 'e1', durationMs: 1 },
      { stepIndex: 0, success: false, errorMessage: 'e2', durationMs: 1 },
      { stepIndex: 0, success: false, errorMessage: 'e3', durationMs: 1 }]

    });
    const ctx = makeContext();
    const wrapper = new ReflexionWrapper({ inner, maxRetries: 2 });
    const plan = await wrapper.plan('g', ctx);
    const result = await wrapper.step(plan, 0, [], ctx, async () => undefined);
    expect(result.success).toBe(false);
    expect(result.errorMessage).toContain('[ReflexionWrapper]');
    expect(result.errorMessage).toContain('Failed after 2 retries');
    expect(inner.stepCalls).toBe(3);
  });

  it('handles inner.step throwing as failure', async () => {
    const inner = makeStubEngine({ stepThrow: new Error('inner-blew-up') });
    const ctx = makeContext();
    const wrapper = new ReflexionWrapper({ inner, maxRetries: 1 });
    const plan = await wrapper.plan('g', ctx);
    const result = await wrapper.step(plan, 0, [], ctx, async () => undefined);
    expect(result.success).toBe(false);
    expect(result.errorMessage).toContain('Failed after 1 retries');
  });

  it('makes no LLM call of its own between attempts', async () => {
    const inner = makeStubEngine({
      stepResults: [
      { stepIndex: 0, success: false, errorMessage: 'oops', toolOutput: {}, durationMs: 1 },
      { stepIndex: 0, success: true, toolOutput: 'ok', durationMs: 1 }]

    });
    const llm = new FakeLlmClient();
    const ctx = makeContext(llm);
    const wrapper = new ReflexionWrapper({ inner, maxRetries: 1 });
    const plan = await wrapper.plan('g', ctx);
    const result = await wrapper.step(plan, 0, [], ctx, async () => undefined);
    expect(result.success).toBe(true);
    expect(inner.stepCalls).toBe(2);
    expect(llm.calls).toHaveLength(0);
  });

  it('synthesize() injects retriesUsed into inner response', async () => {
    const inner = makeStubEngine({
      stepResults: [
      { stepIndex: 0, success: false, errorMessage: 'fail', durationMs: 1 },
      { stepIndex: 0, success: true, toolOutput: 'ok', durationMs: 1 }],

      synthesize: {
        answer: 'final',
        observations: [],
        totalSteps: 1,
        strategy: 'react',
        escalated: false,
        retriesUsed: 999 // should be overwritten
      }
    });
    const ctx = makeContext();
    const wrapper = new ReflexionWrapper({ inner, maxRetries: 2 });
    const plan = await wrapper.plan('g', ctx);
    await wrapper.step(plan, 0, [], ctx, async () => undefined);
    const synth = await wrapper.synthesize([] as Observation[], plan, ctx);
    expect(synth.answer).toBe('final');
    expect(synth.retriesUsed).toBe(1);
  });

  it('gives the retry the error of the failed step as a note (no mutation of original)', async () => {
    let observedNotes: string[] | undefined;
    const inner: ReasoningEngine = {
      strategy: 'react',
      plan: async () => ({ goal: 'g', steps: [{ index: 0, description: 's' }], estimatedComplexity: 'low' }),
      step: async (_p, _i, _t, ctx) => {
        const extended = ctx as typeof ctx & {reflexionNotes?: string[];};
        if (extended.reflexionNotes && extended.reflexionNotes.length > 0) {
          observedNotes = extended.reflexionNotes;
          return { stepIndex: 0, success: true, toolOutput: 'recovered', durationMs: 1 };
        }
        return { stepIndex: 0, success: false, errorMessage: 'first-try-fail', toolOutput: {}, durationMs: 1 };
      },
      observe: async (r) => ({ stepIndex: 0, summary: 's', success: r.success, raw: r }),
      shouldContinue: async () => false,
      synthesize: async () => ({
        answer: '',
        observations: [],
        totalSteps: 0,
        strategy: 'react',
        escalated: false,
        retriesUsed: 0
      })
    };
    const ctx = makeContext();
    const wrapper = new ReflexionWrapper({ inner, maxRetries: 2 });
    const plan = await wrapper.plan('g', ctx);
    const result = await wrapper.step(plan, 0, [], ctx, async () => undefined);
    expect(result.success).toBe(true);
    expect(observedNotes).toEqual(['Step 0 failed: first-try-fail']);
    // Original context must not be mutated
    expect((ctx as typeof ctx & {reflexionNotes?: string[];}).reflexionNotes).toBeUndefined();
  });

  it("a-reasoning-01: retry through a REAL ReactEngine receives the reflexion note in its doctrine", async () => {
    const { ReactEngine } = await import("../../../src/reasoning/react.js");
    const inner = new ReactEngine();
    // ReAct step #1 fails (the tool throws). The wrapper turns the error into
    // the note "Step 0 failed: tool exploded", which reaches the retry's
    // doctrine. The retry answers in text, with no tool.
    const llm = new FakeLlmClient({
      responses: [
        llmJson({ thinking: "call tool", toolName: "boom", toolParams: {} }), // attempt 1 (tool throws)
        llmJson({ thinking: "recovered", text: "ok" }), // retry attempt
      ],
    });
    const ctx = makeContext(llm, { systemPrompt: "BASE" });
    const wrapper = new ReflexionWrapper({ inner, maxRetries: 2 });
    const plan = await wrapper.plan("g", ctx);
    let calls = 0;
    const result = await wrapper.step(plan, 0, [], ctx, async () => {
      calls++;
      if (calls === 1) throw new Error("tool exploded");
      return { ok: true };
    });
    expect(result.success).toBe(true);
    // Two LLM calls only: the failed attempt and the retry.
    expect(llm.calls).toHaveLength(2);
    const reactCalls = llm.calls;
    const retryCall = reactCalls[reactCalls.length - 1];
    // The retry doctrine carries the reflexion preamble + the note + the
    // original base doctrine.
    expect(retryCall.doctrine).toContain("Prior attempt(s) failed");
    expect(retryCall.doctrine).toContain("tool exploded");
    expect(retryCall.doctrine).toContain("BASE");
    // The first (failing) ReAct attempt had NO reflexion note → plain doctrine.
    expect(reactCalls[0].doctrine).toBe("BASE");
  });

  it("a-reasoning-01: success on first attempt → a single LLM call", async () => {
    const { ReactEngine } = await import("../../../src/reasoning/react.js");
    const inner = new ReactEngine();
    const llm = new FakeLlmClient({
      responses: [llmJson({ thinking: "answer", text: "done" })],
    });
    const ctx = makeContext(llm, { systemPrompt: "BASE" });
    const wrapper = new ReflexionWrapper({ inner, maxRetries: 2 });
    const plan = await wrapper.plan("g", ctx);
    const result = await wrapper.step(plan, 0, [], ctx, async () => ({ ok: true }));
    expect(result.success).toBe(true);
    expect(llm.calls).toHaveLength(1);
  });
});