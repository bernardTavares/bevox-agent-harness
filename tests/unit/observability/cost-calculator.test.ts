import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  calculateCostCents,
  calculateCostMicros,
  _resetWarnedModelsForTest } from
"../../../src/observability/cost-calculator.js";

describe("calculateCostCents", () => {
  beforeEach(() => _resetWarnedModelsForTest());

  it("calculates cost for gpt-4o-mini", () => {
    // pricing: prompt=15, completion=60 per 1M
    // 1M prompt + 1M completion = 15 + 60 = 75
    expect(calculateCostCents("gpt-4o-mini", 1_000_000, 1_000_000)).toBe(75);
  });

  it("ceils fractional cents", () => {
    // 100 prompt tokens at rate 15/1M = 0.0015 cents → ceil to 1
    expect(calculateCostCents("gpt-4o-mini", 100, 0)).toBe(1);
  });

  it("returns 0 for zero usage", () => {
    expect(calculateCostCents("gpt-4o-mini", 0, 0)).toBe(0);
  });

  it("returns 0 and warns once on unknown model", () => {
    const logger = { warn: vi.fn() };
    expect(calculateCostCents("mystery-model", 1000, 1000, logger)).toBe(0);
    expect(calculateCostCents("mystery-model", 9999, 9999, logger)).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { model: "mystery-model" },
      expect.stringContaining("unknown model")
    );
  });

  it("warns separately for distinct unknown models", () => {
    const logger = { warn: vi.fn() };
    calculateCostCents("m1", 1, 1, logger);
    calculateCostCents("m2", 1, 1, logger);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("prices a vendor-prefixed id by the model after the last slash", () => {
    // An OpenAI-compatible router names the model "openai/gpt-4o-mini".
    const logger = { warn: vi.fn() };
    expect(calculateCostCents("openai/gpt-4o-mini", 1_000_000, 1_000_000, logger)).toBe(75);
    expect(calculateCostCents("google/gemini-2.0-flash", 1_000_000, 1_000_000, logger)).toBe(50);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("an exact entry wins over the model after the slash", () => {
    expect(calculateCostCents("gpt-4o", 1_000_000, 0)).toBe(250);
  });

  it("returns 0 and warns with the full id when the prefixed model is unknown too", () => {
    const logger = { warn: vi.fn() };
    expect(calculateCostCents("openai/mystery-model", 1000, 1000, logger)).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      { model: "openai/mystery-model" },
      expect.stringContaining("unknown model"),
    );
  });

  it("summing per-call results is monotonic and matches arithmetic (accumulation)", () => {
    // 3 calls of 1M prompt tokens at gpt-4o-mini (15c/1M each) → 15 + 15 + 15 = 45
    let acc = 0;
    for (let i = 0; i < 3; i++) {
      acc += calculateCostCents("gpt-4o-mini", 1_000_000, 0);
    }
    expect(acc).toBe(45);
  });
});

describe("calculateCostMicros", () => {
  beforeEach(() => _resetWarnedModelsForTest());

  it("prices a call in millionths of a dollar", () => {
    // 1200 * 15 + 85 * 60 = 23_100 millionths of a cent = 231 millionths of a dollar
    expect(calculateCostMicros("gpt-4o-mini", 1200, 85)).toBe(231);
    expect(calculateCostMicros("gemini-1.5-flash", 1000, 100)).toBe(105);
  });

  it("rounds to the nearest millionth, not up", () => {
    expect(calculateCostMicros("gpt-4o-mini", 3, 0)).toBe(0); // 0.45
    expect(calculateCostMicros("gpt-4o-mini", 4, 0)).toBe(1); // 0.60
  });

  it("prices a router id by the model after the last slash", () => {
    expect(calculateCostMicros("openai/gpt-4o-mini", 1200, 85)).toBe(231);
  });

  it("reports 0 for an unknown model and warns once, together with the cents figure", () => {
    const logger = { warn: vi.fn() };
    expect(calculateCostMicros("unknown-model", 1000, 1000, logger)).toBe(0);
    expect(calculateCostCents("unknown-model", 1000, 1000, logger)).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
