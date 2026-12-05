import { describe, expect, it } from "vitest";

import { extractAnalyzerOutput } from "../../../src/runtime/execution-handler.js";

function analyzed(intent: unknown) {
  return extractAnalyzerOutput({
    success: true,
    output: { intent, sentiment: "neutral", sentimentConfidence: 0.5, topics: [], urgency: "low" },
  });
}

describe("extractAnalyzerOutput: intent", () => {
  it("keeps an intent of the vocabulary", () => {
    expect(analyzed("scheduling_cancellation").intent).toBe("scheduling_cancellation");
  });

  it("never hands the router a label outside the vocabulary", () => {
    expect(analyzed("business_hours_inquiry").intent).toBe("unknown");
  });

  it("treats a missing intent as unknown", () => {
    expect(analyzed(undefined).intent).toBe("unknown");
  });
});
