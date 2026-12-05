import { describe, expect, it } from "vitest";

import { INTENTS, INTENT_MEANINGS, normalizeIntent } from "../../../src/agents/intents.js";

describe("intent vocabulary", () => {
  it("is the closed list the classifier may return", () => {
    expect(INTENTS).toEqual([
      "scheduling",
      "scheduling_confirmation",
      "scheduling_cancellation",
      "scheduling_reschedule",
      "question",
      "complaint",
      "unknown",
    ]);
  });

  it("explains every intent, for the classifier prompt", () => {
    for (const intent of INTENTS) {
      expect(INTENT_MEANINGS[intent].length).toBeGreaterThan(0);
    }
  });
});

describe("normalizeIntent", () => {
  it("keeps an intent of the vocabulary", () => {
    expect(normalizeIntent("scheduling_reschedule")).toBe("scheduling_reschedule");
    expect(normalizeIntent("complaint")).toBe("complaint");
  });

  it("ignores case and surrounding spaces", () => {
    expect(normalizeIntent("  Question ")).toBe("question");
  });

  it("turns a label outside the vocabulary into unknown", () => {
    expect(normalizeIntent("business_hours_inquiry")).toBe("unknown");
    expect(normalizeIntent("")).toBe("unknown");
  });

  it("turns anything that is not text into unknown", () => {
    expect(normalizeIntent(undefined)).toBe("unknown");
    expect(normalizeIntent(42)).toBe("unknown");
  });
});
