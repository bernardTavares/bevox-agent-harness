import { describe, expect, it } from "vitest";

import {
  newKnowledgeSignals,
  recordGap,
  type KnowledgeGap,
  type KnowledgeSignals,
} from "../../../src/knowledge/signals.js";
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

describe("completeFromResponse with the knowledge signals of the execution", () => {
  const gap: KnowledgeGap = { mode: "tool", query: "do you take credit cards?", best_score: null };

  function signals(over: { sensitive?: boolean; gaps?: KnowledgeGap[] } = {}): KnowledgeSignals {
    const made = newKnowledgeSignals();
    for (const item of over.gaps ?? []) recordGap(made, item);
    made.sensitive = over.sensitive ?? false;
    return made;
  }

  describe("a search matched a sensitive item", () => {
    const sensitiveCompletion = {
      keyKind: "request-human",
      harnessHandoff: "sensitive_topic",
      options: {
        responseText: "",
        sentiment: "neutral",
        strategy: "request-human",
        usage,
        handoffReason: "sensitive_topic",
      },
    };

    it.each([
      ["an answer", response({ answer: "Here is what I found.", outcome: "answer" })],
      [
        "an answer of an engine without outcome",
        response({ answer: "Here is what I found.", strategy: "direct" }),
      ],
      [
        "a handoff with the agent's own reason",
        response({ outcome: "handoff", handoffReason: "the customer asked for a person" }),
      ],
      ["nothing usable", response({ outcome: "none", strategy: "rewoo" })],
    ])("ends with a person, whatever the agent produced: %s", (_label, agentResponse) => {
      const completion = completeFromResponse(agentResponse, {
        sentiment: "neutral",
        usage,
        proposals: [proposal],
        knowledgeSignals: signals({ sensitive: true }),
      });

      expect(completion).toEqual(sensitiveCompletion);
      expect(completion.options).not.toHaveProperty("proposals");
      expect(JSON.stringify(completion)).not.toContain("Here is what I found.");
      expect(JSON.stringify(completion)).not.toContain("the customer asked for a person");
    });

    it("does not throw for a run with nothing usable", () => {
      expect(() =>
        completeFromResponse(response({ outcome: "none" }), {
          sentiment: "neutral",
          proposals: [],
          knowledgeSignals: signals({ sensitive: true }),
        }),
      ).not.toThrow();
    });

    it("still reports the searches that found nothing", () => {
      const completion = completeFromResponse(response({ answer: "x", outcome: "answer" }), {
        sentiment: "neutral",
        proposals: [],
        knowledgeSignals: signals({ sensitive: true, gaps: [gap] }),
      });
      expect(completion.options.knowledgeGaps).toEqual([gap]);
      expect(completion.options.handoffReason).toBe("sensitive_topic");
    });
  });

  describe("no search matched a sensitive item", () => {
    it("changes nothing when there is no gap either", () => {
      const completion = completeFromResponse(
        response({ answer: "We open at 10am.", outcome: "answer", strategy: "plan-execute" }),
        { sentiment: "positive", usage, proposals: [proposal], knowledgeSignals: signals() },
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
      expect(completion).not.toHaveProperty("harnessHandoff");
    });

    it("an answer carries the gaps", () => {
      const completion = completeFromResponse(
        response({ answer: "I do not have that here.", outcome: "answer" }),
        {
          sentiment: "neutral",
          usage,
          proposals: [],
          knowledgeSignals: signals({ gaps: [gap] }),
        },
      );
      expect(completion.keyKind).toBe("success");
      expect(completion.options.responseText).toBe("I do not have that here.");
      expect(completion.options.knowledgeGaps).toEqual([gap]);
    });

    it("a handoff the agent asked for carries the gaps and keeps the agent's reason", () => {
      const completion = completeFromResponse(
        response({ outcome: "handoff", handoffReason: "wants a refund" }),
        { sentiment: "neutral", proposals: [], knowledgeSignals: signals({ gaps: [gap] }) },
      );
      expect(completion.keyKind).toBe("request-human");
      expect(completion.options.handoffReason).toBe("wants a refund");
      expect(completion.options.knowledgeGaps).toEqual([gap]);
      expect(completion).not.toHaveProperty("harnessHandoff");
    });

    it("a run with nothing usable still throws: a failure carries no gap", () => {
      expect(() =>
        completeFromResponse(response({ outcome: "none" }), {
          sentiment: "neutral",
          proposals: [],
          knowledgeSignals: signals({ gaps: [gap] }),
        }),
      ).toThrow(NoUsableAnswerError);
    });
  });
});
