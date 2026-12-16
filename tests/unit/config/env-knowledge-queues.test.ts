import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getEnv, resetEnvCacheForTests } from "../../../src/config/env.js";
import {
  KNOWLEDGE_BATCH_QUEUE_DEFAULT,
  KNOWLEDGE_REQUESTS_QUEUE_DEFAULT,
  KNOWLEDGE_RESULTS_QUEUE_DEFAULT,
} from "../../../src/knowledge/messages.js";

const NAMES = [
  "KNOWLEDGE_REQUESTS_QUEUE_NAME",
  "KNOWLEDGE_BATCH_QUEUE_NAME",
  "KNOWLEDGE_RESULTS_QUEUE_NAME",
  "KNOWLEDGE_BATCH_WORKER_CONCURRENCY",
] as const;

type Name = (typeof NAMES)[number];

describe("the variables of the knowledge queues", () => {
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

  /** The environment as the process would read it with these values, and no other of the four. */
  function read(values: Partial<Record<Name, string>>) {
    for (const name of NAMES) {
      const value = values[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetEnvCacheForTests();
    return getEnv();
  }

  /** Reads the environment where a refused value ends the process, and returns what was printed. */
  function refused(values: Partial<Record<Name, string>>): string {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => read(values)).toThrow("process.exit");
    expect(exit).toHaveBeenCalledWith(1);
    return JSON.stringify(printed.mock.calls);
  }

  it("the batch queue has the default name of the contract, and one long request runs at a time", () => {
    const env = read({});

    expect(env.KNOWLEDGE_BATCH_QUEUE_NAME).toBe(KNOWLEDGE_BATCH_QUEUE_DEFAULT);
    expect(env.KNOWLEDGE_BATCH_QUEUE_NAME).toBe("bevox.knowledge.batch");
    expect(env.KNOWLEDGE_BATCH_WORKER_CONCURRENCY).toBe(1);
    // The other two keep theirs.
    expect(env.KNOWLEDGE_REQUESTS_QUEUE_NAME).toBe(KNOWLEDGE_REQUESTS_QUEUE_DEFAULT);
    expect(env.KNOWLEDGE_RESULTS_QUEUE_NAME).toBe(KNOWLEDGE_RESULTS_QUEUE_DEFAULT);
  });

  it("takes the name and the concurrency of the batch queue from the environment", () => {
    const env = read({
      KNOWLEDGE_BATCH_QUEUE_NAME: "test.knowledge.batch",
      KNOWLEDGE_BATCH_WORKER_CONCURRENCY: "3",
    });

    expect(env.KNOWLEDGE_BATCH_QUEUE_NAME).toBe("test.knowledge.batch");
    expect(env.KNOWLEDGE_BATCH_WORKER_CONCURRENCY).toBe(3);
  });

  it.each([
    ["zero", "0"],
    ["a negative number", "-1"],
    ["a number that is not whole", "1.5"],
    ["a word", "many"],
  ])("refuses a concurrency of the batch queue that is %s", (_label, value) => {
    refused({ KNOWLEDGE_BATCH_WORKER_CONCURRENCY: value });
  });

  it("refuses an empty name for the batch queue", () => {
    refused({ KNOWLEDGE_BATCH_QUEUE_NAME: "" });
  });

  it.each([
    [
      "the batch queue has the name of the requests queue",
      { KNOWLEDGE_BATCH_QUEUE_NAME: KNOWLEDGE_REQUESTS_QUEUE_DEFAULT },
    ],
    [
      "the batch queue has the name of the results queue",
      { KNOWLEDGE_BATCH_QUEUE_NAME: KNOWLEDGE_RESULTS_QUEUE_DEFAULT },
    ],
    [
      "the requests queue has the name of the batch queue",
      { KNOWLEDGE_REQUESTS_QUEUE_NAME: KNOWLEDGE_BATCH_QUEUE_DEFAULT },
    ],
    [
      "the results queue has the name of the batch queue",
      { KNOWLEDGE_RESULTS_QUEUE_NAME: KNOWLEDGE_BATCH_QUEUE_DEFAULT },
    ],
    [
      "the requests queue and the results queue have the same name",
      {
        KNOWLEDGE_REQUESTS_QUEUE_NAME: "test.knowledge",
        KNOWLEDGE_RESULTS_QUEUE_NAME: "test.knowledge",
      },
    ],
    [
      "the three have the same name",
      {
        KNOWLEDGE_REQUESTS_QUEUE_NAME: "test.knowledge",
        KNOWLEDGE_BATCH_QUEUE_NAME: "test.knowledge",
        KNOWLEDGE_RESULTS_QUEUE_NAME: "test.knowledge",
      },
    ],
  ])("%s: the process does not start, and says which names must differ", (_label, values) => {
    const printed = refused(values);

    expect(printed).toContain(
      "KNOWLEDGE_REQUESTS_QUEUE_NAME, KNOWLEDGE_BATCH_QUEUE_NAME and " +
        "KNOWLEDGE_RESULTS_QUEUE_NAME must be three different queue names",
    );
  });

  it("three names of the deployment's own, all different, are taken", () => {
    const env = read({
      KNOWLEDGE_REQUESTS_QUEUE_NAME: "test.knowledge.requests",
      KNOWLEDGE_BATCH_QUEUE_NAME: "test.knowledge.batch",
      KNOWLEDGE_RESULTS_QUEUE_NAME: "test.knowledge.results",
    });

    expect([
      env.KNOWLEDGE_REQUESTS_QUEUE_NAME,
      env.KNOWLEDGE_BATCH_QUEUE_NAME,
      env.KNOWLEDGE_RESULTS_QUEUE_NAME,
    ]).toEqual(["test.knowledge.requests", "test.knowledge.batch", "test.knowledge.results"]);
  });
});
