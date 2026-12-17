import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getEnv, resetEnvCacheForTests } from "../../../src/config/env.js";

const NAMES = [
  "KNOWLEDGE_AUDIT_MIN_SIMILARITY",
  "KNOWLEDGE_AUDIT_MAX_GROUPS",
  "KNOWLEDGE_AUDIT_PARALLELISM",
] as const;

type Name = (typeof NAMES)[number];

describe("the numbers of an audit report", () => {
  const saved: Partial<Record<Name, string | undefined>> = {};

  beforeEach(() => {
    for (const name of NAMES) saved[name] = process.env[name];
  });

  afterEach(() => {
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    resetEnvCacheForTests();
  });

  /** The environment as the process would read it with this value of one of them. */
  function read(name: Name, value: string | undefined) {
    for (const other of NAMES) delete process.env[other];
    if (value !== undefined) process.env[name] = value;
    resetEnvCacheForTests();
    return getEnv();
  }

  /** Reads the environment where a refused value ends the process. */
  function refused(name: Name, value: string): void {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => read(name, value)).toThrow("process.exit");
    expect(exit).toHaveBeenCalledWith(1);
  }

  describe("KNOWLEDGE_AUDIT_MIN_SIMILARITY: the floor of a neighbour", () => {
    const NAME = "KNOWLEDGE_AUDIT_MIN_SIMILARITY";

    it("is 0.5 by default", () => {
      expect(read(NAME, undefined).KNOWLEDGE_AUDIT_MIN_SIMILARITY).toBe(0.5);
    });

    it.each([
      ["0", 0],
      ["0.65", 0.65],
      ["1", 1],
    ])("takes %s from the environment", (value, expected) => {
      expect(read(NAME, value).KNOWLEDGE_AUDIT_MIN_SIMILARITY).toBe(expected);
    });

    it.each([
      ["a negative number", "-0.1"],
      ["more than 1", "1.01"],
      ["a word", "high"],
    ])("refuses %s: the process does not start", (_label, value) => {
      refused(NAME, value);
    });
  });

  describe("KNOWLEDGE_AUDIT_MAX_GROUPS: the groups of one report", () => {
    const NAME = "KNOWLEDGE_AUDIT_MAX_GROUPS";

    it("is 200 groups by default", () => {
      expect(read(NAME, undefined).KNOWLEDGE_AUDIT_MAX_GROUPS).toBe(200);
    });

    it.each([
      ["1", 1],
      ["50", 50],
      ["1000", 1000],
    ])("takes %s from the environment", (value, expected) => {
      expect(read(NAME, value).KNOWLEDGE_AUDIT_MAX_GROUPS).toBe(expected);
    });

    it.each([
      ["zero", "0"],
      ["a negative number", "-1"],
      ["a number that is not whole", "2.5"],
      ["a word", "many"],
    ])("refuses %s: the process does not start", (_label, value) => {
      refused(NAME, value);
    });
  });

  describe("KNOWLEDGE_AUDIT_PARALLELISM: the model calls of one report in flight", () => {
    const NAME = "KNOWLEDGE_AUDIT_PARALLELISM";

    it("is 4 calls at the same time by default", () => {
      expect(read(NAME, undefined).KNOWLEDGE_AUDIT_PARALLELISM).toBe(4);
    });

    it.each([
      ["1", 1],
      ["9", 9],
      ["16", 16],
    ])("takes %s from the environment", (value, expected) => {
      expect(read(NAME, value).KNOWLEDGE_AUDIT_PARALLELISM).toBe(expected);
    });

    it.each([
      ["zero", "0"],
      ["a negative number", "-1"],
      ["more than 16", "17"],
      ["a number that is not whole", "2.5"],
      ["a word", "many"],
    ])("refuses %s: the process does not start", (_label, value) => {
      refused(NAME, value);
    });
  });
});
