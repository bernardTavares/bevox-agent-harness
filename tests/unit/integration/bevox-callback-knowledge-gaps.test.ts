/**
 * `buildCompletePayload` and `knowledge_gaps` (contract 1.3.0): the searches
 * of the knowledge base that found nothing go in `/complete` only when there
 * is at least one, at most 5, and never with a failure outcome.
 */
import { describe, expect, it } from "vitest";

import { buildCompletePayload } from "../../../src/integration/bevox-callback.js";
import {
  KNOWLEDGE_GAPS_MAX,
  newKnowledgeSignals,
  recordGap,
  type KnowledgeGap,
} from "../../../src/knowledge/signals.js";

const GAP: KnowledgeGap = { mode: "tool", query: "do you take credit cards?", best_score: null };

describe("buildCompletePayload: knowledge_gaps", () => {
  it("leaves the field out when no gap is given", () => {
    const payload = buildCompletePayload({ responseText: "We open at 10am.", strategy: "react" });
    expect("knowledge_gaps" in payload).toBe(false);
  });

  it("leaves the field out when the list is empty", () => {
    const payload = buildCompletePayload({
      responseText: "We open at 10am.",
      strategy: "react",
      knowledgeGaps: [],
    });
    expect("knowledge_gaps" in payload).toBe(false);
    expect(payload).toEqual({
      response_text: "We open at 10am.",
      sentiment: "neutral",
      strategy: "react",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    });
  });

  it("sends the gaps of an answer, each with its three fields", () => {
    const payload = buildCompletePayload({
      responseText: "I do not have that here.",
      strategy: "react",
      knowledgeGaps: [GAP, { mode: "auto", query: "and by bank transfer?", best_score: 0.41 }],
    });
    expect(payload.knowledge_gaps).toEqual([
      { mode: "tool", query: "do you take credit cards?", best_score: null },
      { mode: "auto", query: "and by bank transfer?", best_score: 0.41 },
    ]);
  });

  it("sends only the three fields of the contract, whatever else a gap carries", () => {
    const payload = buildCompletePayload({
      responseText: "",
      strategy: "react",
      knowledgeGaps: [{ ...GAP, extra: "not in the contract" } as KnowledgeGap],
    });
    expect(Object.keys(payload.knowledge_gaps?.[0] ?? {})).toEqual(["mode", "query", "best_score"]);
  });

  it("sends at most 5, the first ones", () => {
    const gaps = Array.from({ length: 8 }, (_, i) => ({ ...GAP, query: `question ${i}` }));
    const payload = buildCompletePayload({
      responseText: "",
      strategy: "react",
      knowledgeGaps: gaps,
    });
    expect(payload.knowledge_gaps).toHaveLength(KNOWLEDGE_GAPS_MAX);
    expect(payload.knowledge_gaps?.map((gap) => gap.query)).toEqual([
      "question 0",
      "question 1",
      "question 2",
      "question 3",
      "question 4",
    ]);
  });

  it.each([
    ["no_knowledge_match", "no_knowledge_match"],
    ["the sensitive handoff", "sensitive_topic"],
    ["a reason the agent wrote", "the customer asked for a person"],
  ])("sends the gaps with a human handoff (%s)", (_label, handoffReason) => {
    const payload = buildCompletePayload({
      responseText: "",
      strategy: "request-human",
      handoffReason,
      knowledgeGaps: [GAP],
    });
    expect(payload).toEqual({
      response_text: "",
      sentiment: "neutral",
      strategy: "request-human",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      handoff_reason: handoffReason,
      knowledge_gaps: [GAP],
    });
  });

  it.each(["failed", "aborted_timeout", "aborted_cost"])(
    "never sends the gaps with the failure outcome %s",
    (strategy) => {
      const payload = buildCompletePayload({ responseText: "", strategy, knowledgeGaps: [GAP] });
      expect("knowledge_gaps" in payload).toBe(false);
    },
  );

  it.each(["direct", "react", "plan-execute", "rewoo", "workflow", "request-human"])(
    "sends the gaps with the outcome %s",
    (strategy) => {
      const payload = buildCompletePayload({ responseText: "", strategy, knowledgeGaps: [GAP] });
      expect(payload.knowledge_gaps).toEqual([GAP]);
    },
  );

  it("sends the gaps when no strategy is given (the default is not a failure)", () => {
    const payload = buildCompletePayload({ responseText: "hi", knowledgeGaps: [GAP] });
    expect(payload.strategy).toBe("direct");
    expect(payload.knowledge_gaps).toEqual([GAP]);
  });

  it("takes the list of an execution's signals as it is, and keeps its own copy", () => {
    const signals = newKnowledgeSignals();
    recordGap(signals, GAP);

    const payload = buildCompletePayload({
      responseText: "",
      strategy: "react",
      knowledgeGaps: signals.gaps,
    });
    recordGap(signals, { ...GAP, query: "recorded after the payload was built" });
    signals.gaps[0]!.query = "changed after the payload was built";

    expect(payload.knowledge_gaps).toEqual([GAP]);
  });
});
