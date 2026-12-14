import { describe, expect, it } from "vitest";

import type { KnowledgeConsult } from "../../../src/agents/profile/knowledge-consult.js";
import { CIRCULAR, MAX_DEPTH, TOO_DEEP } from "../../../src/observability/trace-content.js";
import { ExecutionAbortError, NoUsableAnswerError } from "../../../src/runtime/errors.js";
import {
  classificationStep,
  errorLabel,
  errorOutcomeStep,
  llmStep,
  maskText,
  observationStep,
  outcomeStep,
  retrievalStep,
  toolCallStep,
  unreportedErrorStep,
} from "../../../src/runtime/execution-trace-steps.js";

const MARKER = "MARKER-CUSTOMER-TEXT-123";

describe("llmStep", () => {
  it("names the step by the call's role and carries model, tokens, cost and latency", () => {
    expect(
      llmStep({
        purpose: "classify",
        model: "gpt-4o-mini",
        promptTokens: 120,
        completionTokens: 30,
        costUsdMicros: 36,
        latencyMs: 450,
      }),
    ).toEqual({
      type: "llm",
      name: "classify",
      content: "role: classify; model: gpt-4o-mini",
      model: "gpt-4o-mini",
      usage: { promptTokens: 120, completionTokens: 30 },
      costUsdMicros: 36,
      durationMs: 450,
    });
  });

  it("uses `unspecified` when the call declared no role, and carries no input or output", () => {
    const step = llmStep({
      model: "m",
      promptTokens: 0,
      completionTokens: 0,
      costUsdMicros: 0,
      latencyMs: 0,
    });
    expect(step.name).toBe("unspecified");
    expect(step.content).toBe("role: unspecified; model: m");
    expect(step).not.toHaveProperty("input");
    expect(step).not.toHaveProperty("output");
  });
});

describe("classificationStep", () => {
  it("writes intent, sentiment and urgency as labels", () => {
    expect(
      classificationStep({
        intent: "scheduling",
        sentiment: "positive",
        urgency: "high",
        durationMs: 80,
      }),
    ).toEqual({
      type: "classification",
      name: "analyzer",
      content: "intent: scheduling; sentiment: positive; urgency: high",
      durationMs: 80,
    });
  });

  it("never writes a value outside the closed vocabularies", () => {
    const step = classificationStep({
      intent: MARKER,
      sentiment: MARKER,
      urgency: MARKER,
      durationMs: 1,
    });
    expect(step.content).toBe("intent: unknown; sentiment: other; urgency: other");
    expect(JSON.stringify(step)).not.toContain(MARKER);
  });

  it("does not take topics or any other field of the analyzer", () => {
    const step = classificationStep({
      intent: "question",
      sentiment: "neutral",
      urgency: "low",
      durationMs: 1,
      // Extra fields of the analyzer output are ignored.
      ...({ topics: [MARKER] } as object),
    });
    expect(JSON.stringify(step)).not.toContain(MARKER);
  });
});

describe("retrievalStep", () => {
  it("writes the status, the count and, per source, only ids and score", () => {
    const consult: KnowledgeConsult = {
      status: "found",
      block: `excerpts ${MARKER}`,
      excerpts: [
        { documentId: 7, chunkId: 70, score: 0.91, title: MARKER, content: MARKER },
        { documentId: 8, chunkId: 81, score: 0.75, title: undefined, content: MARKER },
      ],
    };
    const step = retrievalStep(consult, 33);
    expect(step).toEqual({
      type: "retrieval",
      name: "knowledge",
      content: "status: found; excerpts used: 2",
      durationMs: 33,
      output: {
        status: "found",
        excerpts: 2,
        sources: [
          { document_id: 7, chunk_id: 70, score: 0.91 },
          { document_id: 8, chunk_id: 81, score: 0.75 },
        ],
      },
    });
    expect(JSON.stringify(step)).not.toContain(MARKER);
  });

  it("writes the sensitive status with its sources by ids and score, and that nothing was used", () => {
    const consult: KnowledgeConsult = {
      status: "sensitive",
      excerpts: [
        { documentId: 9, chunkId: 21, score: 0.8 },
        { documentId: 9, chunkId: 22, score: 0.7 },
      ],
    };
    const step = retrievalStep(consult, 12);
    expect(step).toEqual({
      type: "retrieval",
      name: "knowledge",
      content: "status: sensitive; excerpts used: 0; sensitive sources: 2",
      durationMs: 12,
      output: {
        status: "sensitive",
        excerpts: 0,
        sources: [
          { document_id: 9, chunk_id: 21, score: 0.8 },
          { document_id: 9, chunk_id: 22, score: 0.7 },
        ],
      },
    });
  });

  it("keeps no text of a sensitive source, even if the consult result carried some", () => {
    const consult = {
      status: "sensitive",
      excerpts: [{ documentId: 9, chunkId: 21, score: 0.8, title: MARKER, content: MARKER }],
      block: MARKER,
    } as unknown as KnowledgeConsult;
    const step = retrievalStep(consult, 1);
    expect(JSON.stringify(step)).not.toContain(MARKER);
    expect(step.output).toEqual({
      status: "sensitive",
      excerpts: 0,
      sources: [{ document_id: 9, chunk_id: 21, score: 0.8 }],
    });
  });

  it("writes zero excerpts and no source for every other status, without the reason text", () => {
    for (const consult of [
      { status: "skipped" },
      { status: "none" },
      { status: "unavailable", reason: MARKER },
    ] as KnowledgeConsult[]) {
      const step = retrievalStep(consult, 2);
      expect(step.content).toBe(`status: ${consult.status}; excerpts used: 0`);
      expect(step.output).toEqual({ status: consult.status, excerpts: 0, sources: [] });
      expect(JSON.stringify(step)).not.toContain(MARKER);
    }
  });
});

describe("maskText", () => {
  it("replaces every string by its length, at any depth, and keeps numbers and booleans", () => {
    expect(
      maskText({
        text: "hello",
        count: 3,
        urgent: true,
        none: null,
        nested: { list: ["ab", 4, { deeper: "xyz" }] },
      }),
    ).toEqual({
      text: "[text: 5 chars]",
      count: 3,
      urgent: true,
      none: null,
      nested: { list: ["[text: 2 chars]", 4, { deeper: "[text: 3 chars]" }] },
    });
  });

  it("masks a bare string", () => {
    expect(maskText(MARKER)).toBe(`[text: ${MARKER.length} chars]`);
  });

  it("stops at the depth limit and on cycles", () => {
    let deep: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < MAX_DEPTH + 2; i++) deep = { next: deep };
    expect(JSON.stringify(maskText(deep))).toContain(JSON.stringify(TOO_DEEP));

    const cyclic: Record<string, unknown> = { a: "x" };
    cyclic["self"] = cyclic;
    expect(maskText(cyclic)).toEqual({ a: "[text: 1 chars]", self: CIRCULAR });
  });

  it("does not mutate its input", () => {
    const input = { text: "hello", list: ["a"] };
    maskText(input);
    expect(input).toEqual({ text: "hello", list: ["a"] });
  });
});

describe("toolCallStep", () => {
  it("records an ordinary tool as it ran: parameters and result data", () => {
    expect(
      toolCallStep({
        toolName: "search-faq",
        category: "knowledge",
        durationMs: 12,
        params: { query: "opening hours" },
        result: { success: true, data: { hits: 2, first: "We open at 8" } },
      }),
    ).toEqual({
      type: "tool_call",
      name: "search-faq",
      content: "ok",
      durationMs: 12,
      input: { query: "opening hours" },
      output: { hits: 2, first: "We open at 8" },
      isError: false,
    });
  });

  it("records a failed result with its error", () => {
    expect(
      toolCallStep({
        toolName: "create-appointment",
        category: "calendar",
        durationMs: 5,
        params: { slot: 1 },
        result: { success: false, error: "slot taken" },
      }),
    ).toMatchObject({ content: "failed", output: { error: "slot taken" }, isError: true });
  });

  it("records a tool that threw by the error's class only", () => {
    const step = toolCallStep({
      toolName: "create-appointment",
      category: "calendar",
      durationMs: 5,
      params: { slot: 1 },
      threw: true,
      error: new TypeError(MARKER),
    });
    expect(step).toMatchObject({
      content: "failed",
      output: { error: "TypeError" },
      isError: true,
    });
    expect(JSON.stringify(step)).not.toContain(MARKER);
  });

  it("masks every string of a messaging tool, in parameters and in result", () => {
    const step = toolCallStep({
      toolName: "send-message",
      category: "messaging",
      durationMs: 3,
      params: { text: MARKER, meta: { channel: MARKER, priority: 2 } },
      result: { success: true, data: { proposal: { params: { text: MARKER } }, sent: true } },
    });
    expect(step.input).toEqual({
      text: `[text: ${MARKER.length} chars]`,
      meta: { channel: `[text: ${MARKER.length} chars]`, priority: 2 },
    });
    expect(step.output).toEqual({
      proposal: { params: { text: `[text: ${MARKER.length} chars]` } },
      sent: true,
    });
    expect(JSON.stringify(step)).not.toContain(MARKER);
  });

  it("masks the error of a failed messaging tool", () => {
    const step = toolCallStep({
      toolName: "request-human",
      category: "messaging",
      durationMs: 1,
      params: { reason: MARKER },
      result: { success: false, error: MARKER },
    });
    expect(JSON.stringify(step)).not.toContain(MARKER);
    expect(step.isError).toBe(true);
  });

  it("treats a tool that was not found strictly: no category, strings masked", () => {
    const step = toolCallStep({
      toolName: "no-such-tool",
      category: undefined,
      refused: "tool not found",
      durationMs: 0,
      params: { text: MARKER },
      result: { success: false, error: "Tool not found: no-such-tool" },
    });
    expect(step.content).toBe("tool not found");
    expect(step.isError).toBe(true);
    expect(step.input).toEqual({ text: `[text: ${MARKER.length} chars]` });
    expect(JSON.stringify(step)).not.toContain(MARKER);
  });

  it("records a denied tool by its own category", () => {
    const denied = toolCallStep({
      toolName: "send-message",
      category: "messaging",
      refused: "permission denied",
      durationMs: 0,
      params: { text: MARKER },
      result: { success: false, error: "PERMISSION_DENIED" },
    });
    expect(denied.content).toBe("permission denied");
    expect(JSON.stringify(denied)).not.toContain(MARKER);

    const deniedPlain = toolCallStep({
      toolName: "read-profile",
      category: "memory",
      refused: "permission denied",
      durationMs: 0,
      params: { field: "name" },
      result: { success: false, error: "PERMISSION_DENIED" },
    });
    expect(deniedPlain).toMatchObject({
      content: "permission denied",
      input: { field: "name" },
      output: { error: "PERMISSION_DENIED" },
      isError: true,
    });
  });

  it("passes a result that is not a ToolResult as it is", () => {
    expect(
      toolCallStep({
        toolName: "x",
        category: "knowledge",
        durationMs: 0,
        params: {},
        result: 42,
      }),
    ).toMatchObject({ content: "ok", output: 42, isError: false });
  });
});

describe("observationStep", () => {
  const base = {
    engineStrategy: "react" as const,
    stepIndex: 2,
    stepResult: {
      stepIndex: 2,
      success: true,
      toolName: "send-message",
      toolParams: { text: MARKER },
      toolOutput: MARKER,
      thinkingTrace: MARKER,
      durationMs: 9,
    },
    observation: {
      stepIndex: 2,
      summary: MARKER,
      success: true,
      raw: {} as never,
      stopSignal: true,
    },
    resolvedSystemPrompt: MARKER,
  };

  it("writes labels only: step, result, tool, stop", () => {
    const step = observationStep(base);
    expect(step).toEqual({
      type: "observation",
      name: "react",
      content: "step 2; ok; tool: send-message; stop",
    });
    expect(JSON.stringify(step)).not.toContain(MARKER);
  });

  it("writes a failed step without a tool", () => {
    const step = observationStep({
      ...base,
      stepIndex: 0,
      stepResult: { stepIndex: 0, success: false, durationMs: 1, errorMessage: MARKER },
      observation: { ...base.observation, success: false, stopSignal: undefined },
    });
    expect(step.content).toBe("step 0; failed");
    expect(JSON.stringify(step)).not.toContain(MARKER);
  });
});

describe("outcome steps", () => {
  it("names the outcome by the strategy sent in /complete", () => {
    expect(outcomeStep({ strategy: "react" })).toEqual({
      type: "outcome",
      name: "react",
      content: "react",
    });
    expect(outcomeStep({ strategy: "request-human", detail: "no_knowledge_match" })).toEqual({
      type: "outcome",
      name: "request-human",
      content: "request-human: no_knowledge_match",
    });
    expect(outcomeStep({ strategy: "workflow", detail: "failed", isError: true })).toEqual({
      type: "outcome",
      name: "workflow",
      content: "workflow: failed",
      isError: true,
    });
  });

  it("labels an abort by its reason and an error by its class, never its message", () => {
    expect(errorLabel(new ExecutionAbortError("cost_ceiling", MARKER, false))).toBe("cost_ceiling");
    expect(errorLabel(new NoUsableAnswerError(MARKER))).toBe("NoUsableAnswerError");
    expect(errorLabel(new Error(`fetch failed ${MARKER}`))).toBe("Error (network)");
    expect(errorLabel(new Error(MARKER))).toBe("Error");
    const odd = new Error(MARKER);
    odd.name = `name with ${MARKER}`;
    expect(errorLabel(odd)).toBe("Error");
    expect(errorLabel(MARKER)).toBe("non-error value");

    const step = errorOutcomeStep(
      "aborted_timeout",
      new ExecutionAbortError("phase_timeout", MARKER),
    );
    expect(step).toEqual({
      type: "outcome",
      name: "aborted_timeout",
      content: "aborted_timeout: phase_timeout",
      isError: true,
    });
  });

  it("records an error that left without any /complete", () => {
    const step = unreportedErrorStep(new TypeError(MARKER));
    expect(step).toEqual({
      type: "outcome",
      name: "error",
      content: "error: TypeError; no /complete sent",
      isError: true,
    });
  });
});
