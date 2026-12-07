import { describe, expect, it } from "vitest";

import { parseStepAction, StepActionError } from "../../../src/reasoning/step-action.js";

const TOOL_CALL = JSON.stringify({
  thinking: "the customer asked for a person",
  toolName: "request-human",
  toolParams: { reason: "asked for a person" },
});

describe("parseStepAction", () => {
  it("reads a tool call", () => {
    expect(parseStepAction(TOOL_CALL)).toEqual({
      kind: "tool",
      thinking: "the customer asked for a person",
      toolName: "request-human",
      toolParams: { reason: "asked for a person" },
    });
  });

  it("gives a tool call without parameters an empty object", () => {
    expect(parseStepAction('{"toolName":"read-profile"}')).toEqual({
      kind: "tool",
      thinking: undefined,
      toolName: "read-profile",
      toolParams: {},
    });
  });

  it("reads a final answer", () => {
    expect(parseStepAction('{"thinking":"done","text":"We open at 10am."}')).toEqual({
      kind: "answer",
      thinking: "done",
      text: "We open at 10am.",
    });
  });

  it("uses the first complete JSON object and ignores what the model wrote after it", () => {
    const reply = `${TOOL_CALL}\n}\n\n${TOOL_CALL}\n{"thinking": "the customer asked for a`;
    expect(parseStepAction(reply)).toMatchObject({ kind: "tool", toolName: "request-human" });
  });

  it("reads an object wrapped in a markdown fence", () => {
    const reply = '```json\n{"thinking":"done","text":"We open at 10am."}\n```';
    expect(parseStepAction(reply)).toMatchObject({ kind: "answer", text: "We open at 10am." });
  });

  it("rejects a JSON object cut before its end", () => {
    expect(() => parseStepAction('{"thinking":"about Saturdays","text":"Yes, we open on Sat')).toThrow(
      StepActionError,
    );
  });

  it("rejects an object with neither toolName nor text", () => {
    expect(() => parseStepAction('{"thinking":"done","answer":"We open at 10am."}')).toThrow(
      StepActionError,
    );
  });

  it("rejects a reply with no JSON object", () => {
    expect(() => parseStepAction("We open at 10am.")).toThrow(StepActionError);
  });

  it("does not repeat the reply in the error, which is logged and traced", () => {
    const written = "words only the model wrote";
    try {
      parseStepAction(`{"thinking":"${written}","text":"cut`);
      expect.unreachable("a cut object must be rejected");
    } catch (err) {
      expect((err as Error).message).not.toContain(written);
    }
  });
});
