import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getEnv, resetEnvCacheForTests } from "../../../src/config/env.js";

const NAME = "KNOWLEDGE_EVALUATION_PARALLELISM";

describe("the parallelism of an evaluation round", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[NAME];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[NAME];
    else process.env[NAME] = saved;
    resetEnvCacheForTests();
  });

  /** The environment as the process would read it with this value. */
  function read(value: string | undefined) {
    if (value === undefined) delete process.env[NAME];
    else process.env[NAME] = value;
    resetEnvCacheForTests();
    return getEnv();
  }

  /** Reads the environment where a refused value ends the process. */
  function refused(value: string): void {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => read(value)).toThrow("process.exit");
    expect(exit).toHaveBeenCalledWith(1);
  }

  it("is 4 questions at the same time by default", () => {
    expect(read(undefined).KNOWLEDGE_EVALUATION_PARALLELISM).toBe(4);
  });

  it.each([
    ["1", 1],
    ["9", 9],
    ["16", 16],
  ])("takes %s from the environment", (value, expected) => {
    expect(read(value).KNOWLEDGE_EVALUATION_PARALLELISM).toBe(expected);
  });

  it.each([
    ["zero", "0"],
    ["a negative number", "-1"],
    ["more than 16", "17"],
    ["a number that is not whole", "2.5"],
    ["a word", "many"],
  ])("refuses %s: the process does not start", (_label, value) => {
    refused(value);
  });
});
