import { describe, expect, it } from "vitest";

import type { AgentResponse } from "../../../src/reasoning/engine.js";
import { completeFromResponse } from "../../../src/runtime/complete-from-response.js";
import { NoUsableAnswerError } from "../../../src/runtime/errors.js";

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

const usage = { prompt_tokens: 12, completion_tokens: 3 };
const proposal = { action: "create-appointment", params: { x: 1 }, idempotency_key: "k1" };

describe("completeFromResponse", () => {
  it("an answer keeps the engine strategy, the text and the proposals", () => {
    const completion = completeFromResponse(
      response({ answer: "We open at 10am.", outcome: "answer", strategy: "plan-execute" }),
      { sentiment: "positive", usage, proposals: [proposal] },
    );
    expect(completion).toEqual({
      keyKind: "success",
      options: {
        responseText: "We open at 10am.",
        sentiment: "positive",
        strategy: "plan-execute",
        usage,
        proposals: [proposal],
      },
    });
  });

  it("a response without outcome (direct, workflow) is treated as an answer", () => {
    const completion = completeFromResponse(response({ answer: "hi", strategy: "direct" }), {
      sentiment: "neutral",
      proposals: [],
    });
    expect(completion.keyKind).toBe("success");
    expect(completion.options.strategy).toBe("direct");
    expect(completion.options.responseText).toBe("hi");
  });

  it("a handoff becomes request-human with the reason, empty text and no proposals", () => {
    const completion = completeFromResponse(
      response({ outcome: "handoff", handoffReason: "wants a refund" }),
      { sentiment: "frustrated", usage, proposals: [proposal] },
    );
    expect(completion).toEqual({
      keyKind: "request-human",
      options: {
        responseText: "",
        sentiment: "frustrated",
        strategy: "request-human",
        usage,
        handoffReason: "wants a refund",
      },
    });
  });

  it("outcome none throws NoUsableAnswerError naming the engine", () => {
    expect(() =>
      completeFromResponse(response({ outcome: "none", strategy: "rewoo" }), {
        sentiment: "neutral",
        proposals: [],
      }),
    ).toThrow(NoUsableAnswerError);
    expect(() =>
      completeFromResponse(response({ outcome: "none", strategy: "rewoo" }), {
        sentiment: "neutral",
        proposals: [],
      }),
    ).toThrow(/rewoo/);
  });
});
