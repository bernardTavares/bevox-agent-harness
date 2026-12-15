import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getEnv, resetEnvCacheForTests } from "../../../src/config/env.js";

describe("KNOWLEDGE_TASK_MODEL", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.KNOWLEDGE_TASK_MODEL;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.KNOWLEDGE_TASK_MODEL;
    else process.env.KNOWLEDGE_TASK_MODEL = saved;
    resetEnvCacheForTests();
  });

  function read(value: string | undefined) {
    if (value === undefined) delete process.env.KNOWLEDGE_TASK_MODEL;
    else process.env.KNOWLEDGE_TASK_MODEL = value;
    resetEnvCacheForTests();
    return getEnv().KNOWLEDGE_TASK_MODEL;
  }

  it("is optional: absent means the default model of the process", () => {
    expect(read(undefined)).toBeUndefined();
  });

  it("an empty value is absent, as a line left empty in an env file is", () => {
    expect(read("")).toBeUndefined();
    expect(read("   ")).toBeUndefined();
  });

  it.each([
    "openai/gpt-4o-mini",
    "gemini/gemini-2.0-flash",
    "anthropic/some-model",
    "openai/vendor/model",
  ])("takes a model with its provider prefix: %s", (model) => {
    expect(read(model)).toBe(model);
  });

  it.each([
    ["no provider prefix", "gpt-4o-mini"],
    ["a provider the harness does not have", "acme/some-model"],
    ["a provider the gateway would not recognise by its case", "OpenAI/gpt-4o-mini"],
    ["a provider and no model", "openai/"],
    ["characters a model id does not have", "openai/gpt 4o"],
  ])("refuses a value with %s: the process does not start", (_label, value) => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => read(value)).toThrow("process.exit");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
