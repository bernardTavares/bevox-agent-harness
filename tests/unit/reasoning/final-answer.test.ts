import { describe, expect, it } from "vitest";

import type { Observation } from "../../../src/reasoning/engine.js";
import { resolveFinalAnswer, toAgentResponse } from "../../../src/reasoning/final-answer.js";

function toolObs(
  stepIndex: number,
  toolName: string,
  toolOutput: unknown,
  opts: { success?: boolean; stopSignal?: boolean } = {},
): Observation {
  const success = opts.success ?? true;
  return {
    stepIndex,
    summary: JSON.stringify(toolOutput),
    success,
    raw: { stepIndex, success, toolName, toolOutput, durationMs: 1 },
    stopSignal: opts.stopSignal,
  };
}

function textObs(stepIndex: number, text: string): Observation {
  return {
    stepIndex,
    summary: JSON.stringify({ text }),
    success: true,
    raw: { stepIndex, success: true, toolOutput: { text }, durationMs: 1 },
  };
}

function errorObs(stepIndex: number, message: string): Observation {
  return {
    stepIndex,
    summary: `[Error] ${message}`,
    success: false,
    raw: { stepIndex, success: false, errorMessage: message, durationMs: 1 },
  };
}

describe("resolveFinalAnswer", () => {
  it("returns none when there are no observations", () => {
    expect(resolveFinalAnswer([])).toEqual({ kind: "none" });
  });

  it("returns the final plain text as the answer, not its JSON envelope", () => {
    expect(resolveFinalAnswer([textObs(0, "Hello! We open at 10am.")])).toEqual({
      kind: "answer",
      text: "Hello! We open at 10am.",
    });
  });

  it("returns none when the final text is blank", () => {
    expect(resolveFinalAnswer([textObs(0, "   ")])).toEqual({ kind: "none" });
  });

  it("returns the message of an executed send-message", () => {
    const obs = toolObs(
      0,
      "send-message",
      { success: true, data: { sent: true, message: "See you tomorrow." } },
      { stopSignal: true },
    );
    expect(resolveFinalAnswer([obs])).toEqual({ kind: "answer", text: "See you tomorrow." });
  });

  it("accepts the legacy unwrapped send-message shape", () => {
    const obs = toolObs(0, "send-message", { message: "legacy" }, { stopSignal: true });
    expect(resolveFinalAnswer([obs])).toEqual({ kind: "answer", text: "legacy" });
  });

  it("returns the drafted text of a proposed send-message", () => {
    const obs = toolObs(
      0,
      "send-message",
      {
        success: true,
        data: { proposal: { action: "send-message", params: { message: "Draft reply" } } },
      },
      { stopSignal: true },
    );
    expect(resolveFinalAnswer([obs])).toEqual({ kind: "answer", text: "Draft reply" });
  });

  it("returns a handoff with the agent's reason and team", () => {
    const obs = toolObs(
      0,
      "request-human",
      { success: true, data: { handoff: true, reason: "wants a refund", team_id: 7 } },
      { stopSignal: true },
    );
    expect(resolveFinalAnswer([obs])).toEqual({
      kind: "handoff",
      reason: "wants a refund",
      teamId: 7,
    });
  });

  it("returns a handoff with an empty reason when the tool gave none", () => {
    const obs = toolObs(0, "request-human", { success: true, data: { handoff: true } });
    expect(resolveFinalAnswer([obs])).toEqual({ kind: "handoff", reason: "", teamId: null });
  });

  it("returns none when the last step failed, even after a successful tool call", () => {
    const search = toolObs(0, "search-faq", { success: true, data: { items: ["a"] } });
    expect(resolveFinalAnswer([search, errorObs(1, "llm down")])).toEqual({ kind: "none" });
  });

  it("returns none when the run ends on a non-stop tool, even if its data has a message", () => {
    const obs = toolObs(0, "create-appointment", {
      success: true,
      data: { id: "apt-1", message: "Appointment created" },
    });
    expect(resolveFinalAnswer([obs])).toEqual({ kind: "none" });
  });

  it("prefers the stop tool over later observations (plan-execute does not flag stopSignal)", () => {
    const sent = toolObs(0, "send-message", { success: true, data: { message: "Done!" } });
    const later = toolObs(1, "log-note", { success: true, data: { ok: true } });
    expect(resolveFinalAnswer([sent, later])).toEqual({ kind: "answer", text: "Done!" });
  });

  it("returns none when the stop tool itself failed", () => {
    const obs = toolObs(
      0,
      "send-message",
      { success: false, error: "RATE_LIMITED" },
      { success: false, stopSignal: true },
    );
    expect(resolveFinalAnswer([obs])).toEqual({ kind: "none" });
  });

  it("honours stopSignal for a custom stop tool", () => {
    const obs = toolObs(
      0,
      "final-answer",
      { success: true, data: { message: "custom stop" } },
      { stopSignal: true },
    );
    expect(resolveFinalAnswer([obs])).toEqual({ kind: "answer", text: "custom stop" });
  });
});

describe("toAgentResponse", () => {
  it("maps an answer to the AgentResponse shape", () => {
    const observations = [textObs(0, "hi")];
    expect(
      toAgentResponse({ kind: "answer", text: "hi" }, observations, {
        strategy: "react",
        escalated: false,
      }),
    ).toEqual({
      answer: "hi",
      observations,
      totalSteps: 1,
      strategy: "react",
      escalated: false,
      retriesUsed: 0,
      outcome: "answer",
    });
  });

  it("maps a handoff to an empty answer plus the reason", () => {
    const res = toAgentResponse({ kind: "handoff", reason: "refund", teamId: null }, [], {
      strategy: "rewoo",
      escalated: false,
    });
    expect(res.answer).toBe("");
    expect(res.outcome).toBe("handoff");
    expect(res.handoffReason).toBe("refund");
  });

  it("maps none to an empty answer with outcome none", () => {
    const res = toAgentResponse({ kind: "none" }, [], {
      strategy: "plan-execute",
      escalated: true,
    });
    expect(res.answer).toBe("");
    expect(res.outcome).toBe("none");
    expect(res.escalated).toBe(true);
    expect(res.handoffReason).toBeUndefined();
  });
});
