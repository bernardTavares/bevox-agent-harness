import { describe, expect, it } from "vitest";

import { isValidModelString } from "../../../../src/integration/llm/model-id.js";

describe("isValidModelString", () => {
  it.each([
    "gpt-4o-mini",
    "openai/gpt-4o",
    "gemini/gemini-2.0-flash",
    "openai/anthropic/claude-haiku-5.5",
    "openai/deepseek/deepseek-v4.1-flash",
  ])("accepts %s", (model) => {
    expect(isValidModelString(model)).toBe(true);
  });

  it.each([
    ["an empty string", ""],
    ["a provider prefix that is not known", "deepseek/deepseek-v4-pro"],
    ["a colon variant", "openai/gpt-4o:free"],
    ["a space", "openai/gpt 4o"],
    ["more than 64 characters", `openai/${"x".repeat(60)}`],
  ])("rejects %s", (_label, model) => {
    expect(isValidModelString(model)).toBe(false);
  });
});
