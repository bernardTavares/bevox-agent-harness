import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import * as Ajv2020Ns from "ajv/dist/2020.js";
import yaml from "js-yaml";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { TraceSendError, type TraceEntry } from "../../../src/integration/bevox-callback.js";
import { summarize, type TraceContentMode } from "../../../src/observability/trace-content.js";
import {
  createTraceRecorder,
  type TraceRecorder,
  type TraceRecorderLogger,
  type TraceRecorderOptions,
  type TraceRecorderStats,
  type TraceStep,
} from "../../../src/observability/trace-recorder.js";

// ---------------------------------------------------------------------------
// Contract: TraceEntry straight from the YAML (same approach as the contract test)
// ---------------------------------------------------------------------------

const SPEC_PATH = fileURLToPath(new URL("../../../openapi/agent-harness-v1.yaml", import.meta.url));
const spec = yaml.load(readFileSync(SPEC_PATH, "utf8")) as {
  components: { schemas: Record<string, object> };
};
type AjvCtor = new (opts?: Record<string, unknown>) => {
  compile: (schema: object) => ((data: unknown) => boolean) & { errors?: unknown };
};
const Ajv2020 =
  (Ajv2020Ns as unknown as { default?: AjvCtor }).default ?? (Ajv2020Ns as unknown as AjvCtor);
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
const validateTrace = ajv.compile(spec.components.schemas["TraceEntry"]!);

function expectValidEntry(entry: unknown): void {
  const ok = validateTrace(entry);
  expect(ok, JSON.stringify(validateTrace.errors)).toBe(true);
  expect(entryBytes(entry)).toBeLessThanOrEqual(16 * 1024);
}

function entryBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const EXECUTION_ID = "exec-test-1";
const TOKEN = "test-token";
const FIXED_NOW = new Date("2026-01-01T10:00:00.000Z");

interface LogLine {
  level: "info" | "warn";
  obj: unknown;
  msg: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type SendResult = { accepted: number; rejected: number };
type SendImpl = (entries: TraceEntry[]) => Promise<SendResult> | SendResult;

interface Harness {
  recorder: TraceRecorder;
  /** Every batch handed to `send`, in call order. */
  calls: TraceEntry[][];
  /** Batches answered 2xx, in order. */
  delivered: TraceEntry[][];
  logs: LogLine[];
  maxConcurrent: () => number;
  /** Replace what the next calls to `send` do. */
  setSend: (impl: SendImpl) => void;
}

function acceptAll(entries: TraceEntry[]): SendResult {
  return { accepted: entries.length, rejected: 0 };
}

function setup(
  overrides: Partial<Pick<TraceRecorderOptions, "contentMode" | "attempt" | "now">> = {},
  initial: SendImpl = acceptAll,
): Harness {
  const calls: TraceEntry[][] = [];
  const delivered: TraceEntry[][] = [];
  const logs: LogLine[] = [];
  let impl: SendImpl = initial;
  let active = 0;
  let maxActive = 0;

  const send: TraceRecorderOptions["send"] = (executionId, token, entries) => {
    expect(executionId).toBe(EXECUTION_ID);
    expect(token).toBe(TOKEN);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries.length).toBeLessThanOrEqual(100);
    const snapshot = entries.map((e) => structuredClone(e));
    calls.push(snapshot);
    active += 1;
    maxActive = Math.max(maxActive, active);
    let result: Promise<SendResult> | SendResult;
    try {
      result = impl(entries);
    } catch (err) {
      active -= 1;
      throw err;
    }
    return Promise.resolve(result).then(
      (r) => {
        active -= 1;
        delivered.push(snapshot);
        return r;
      },
      (err: unknown) => {
        active -= 1;
        throw err;
      },
    );
  };

  const logger: TraceRecorderLogger = {
    info: (obj, msg) => logs.push({ level: "info", obj, msg }),
    warn: (obj, msg) => logs.push({ level: "warn", obj, msg }),
  };

  const recorder = createTraceRecorder({
    executionId: EXECUTION_ID,
    token: TOKEN,
    attempt: overrides.attempt ?? 1,
    contentMode: overrides.contentMode ?? "summary",
    send,
    logger,
    now: overrides.now ?? (() => FIXED_NOW),
  });

  return {
    recorder,
    calls,
    delivered,
    logs,
    maxConcurrent: () => maxActive,
    setSend: (next) => {
      impl = next;
    },
  };
}

function step(i: number, extra: Partial<TraceStep> = {}): TraceStep {
  return { type: "thought", content: `step ${i}`, ...extra };
}

function recordMany(h: Harness, from: number, count: number, extra: Partial<TraceStep> = {}) {
  for (let i = from; i < from + count; i++) h.recorder.record(step(i, extra));
}

const flush = () => vi.advanceTimersByTimeAsync(0);

function stepsOf(batches: TraceEntry[][]): number[] {
  return batches.flat().map((e) => e.step);
}

function expectInvariant(stats: TraceRecorderStats): void {
  expect(stats.recorded).toBe(stats.sent + stats.dropped);
}

function range(from: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => from + i);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

describe("record(): the contract entry", () => {
  it("record() returns nothing and is typed void", () => {
    const h = setup();
    expectTypeOf(h.recorder.record).returns.toEqualTypeOf<void>();
    expect(h.recorder.record(step(0))).toBeUndefined();
  });

  it("builds the contract entry with the recorder's step, attempt and timestamp", async () => {
    const h = setup({ attempt: 3 });
    h.recorder.record({
      type: "llm",
      name: "reason",
      content: "The model asked for a tool.",
      durationMs: 840,
      model: "openai/gpt-4o-mini",
      usage: { promptTokens: 1200, completionTokens: 85 },
      costUsdMicros: 231,
      input: { messages: 4 },
      output: { tool: "read-calendar" },
      isError: false,
    });
    await h.recorder.close();

    expect(h.calls).toHaveLength(1);
    const [entry] = h.calls[0]!;
    expect(entry).toEqual({
      step: 0,
      attempt: 3,
      timestamp: "2026-01-01T10:00:00.000Z",
      type: "llm",
      content: "The model asked for a tool.",
      name: "reason",
      duration_ms: 840,
      model: "openai/gpt-4o-mini",
      usage: { prompt_tokens: 1200, completion_tokens: 85 },
      cost_usd_micros: 231,
      input: { messages: 4 },
      output: { tool: "read-calendar" },
      is_error: false,
    });
    expectValidEntry(entry);
  });

  it("numbers steps 0, 1, 2, ... even when they are recorded at the same instant", async () => {
    const h = setup();
    recordMany(h, 0, 45);
    await h.recorder.close();
    expect(stepsOf(h.calls)).toEqual(range(0, 45));
    for (const entry of h.calls.flat()) {
      expect(entry.timestamp).toBe(FIXED_NOW.toISOString());
      expectValidEntry(entry);
    }
  });

  it("enforces the contract limits on text and numbers", async () => {
    const h = setup();
    h.recorder.record({
      type: "tool_call",
      name: "n".repeat(500),
      model: "m".repeat(500),
      content: "c".repeat(5000),
      durationMs: 12.7,
      usage: { promptTokens: Number.NaN, completionTokens: -1 },
      costUsdMicros: 0.4,
    });
    h.recorder.record({
      type: "tool_call",
      content: "x",
      durationMs: -5,
      usage: { promptTokens: 10.4, completionTokens: Number.POSITIVE_INFINITY },
      costUsdMicros: Number.NaN,
    });
    h.recorder.record({
      type: "tool_call",
      content: "y",
      durationMs: Number.POSITIVE_INFINITY,
      usage: {},
      costUsdMicros: -1,
    });
    await h.recorder.close();

    const [a, b, c] = h.calls.flat();
    expect(a!.name!.length).toBeLessThanOrEqual(120);
    expect(a!.model!.length).toBeLessThanOrEqual(120);
    expect(a!.content.length).toBeLessThanOrEqual(2000);
    expect(a!.duration_ms).toBe(13);
    expect(a!.usage).toBeUndefined();
    expect(a!.cost_usd_micros).toBe(0);

    expect(b!.duration_ms).toBeUndefined();
    expect(b!.usage).toEqual({ prompt_tokens: 10 });
    expect(b!.cost_usd_micros).toBeUndefined();

    expect(c!.duration_ms).toBeUndefined();
    expect(c!.usage).toBeUndefined();
    expect(c!.cost_usd_micros).toBeUndefined();
    expect("usage" in c!).toBe(false);

    for (const entry of [a, b, c]) expectValidEntry(entry);
  });

  it("summary mode: input and output are masked and capped; undefined is left out", async () => {
    const h = setup({ contentMode: "summary" });
    h.recorder.record({
      type: "tool_call",
      content: "called",
      input: { password: "changeme", date: "2026-04-06" },
      output: "z".repeat(5000),
    });
    h.recorder.record({ type: "tool_call", content: "no io", input: undefined });
    await h.recorder.close();

    const [first, second] = h.calls.flat();
    expect(first!.input).toEqual(
      summarize({ password: "changeme", date: "2026-04-06" }, "summary"),
    );
    expect(JSON.stringify(first!.input)).not.toContain("changeme");
    expect(first!.output).toEqual(summarize("z".repeat(5000), "summary"));
    expect("input" in second!).toBe(false);
    expect("output" in second!).toBe(false);
    for (const entry of [first, second]) expectValidEntry(entry);
  });

  it("none mode: no input, no output, content is the type; metadata stays", async () => {
    const h = setup({ contentMode: "none" });
    h.recorder.record({
      type: "tool_call",
      name: "read-calendar",
      content: "MARKER-CONTENT-NONE",
      durationMs: 5,
      usage: { promptTokens: 1 },
      costUsdMicros: 2,
      input: { q: "MARKER-INPUT-NONE" },
      output: { r: "MARKER-OUTPUT-NONE" },
      isError: true,
    });
    await h.recorder.close();

    const [entry] = h.calls.flat();
    expect(entry).toEqual({
      step: 0,
      attempt: 1,
      timestamp: FIXED_NOW.toISOString(),
      type: "tool_call",
      content: "tool_call",
      name: "read-calendar",
      duration_ms: 5,
      usage: { prompt_tokens: 1 },
      cost_usd_micros: 2,
      is_error: true,
    });
    expect(JSON.stringify(h.calls)).not.toMatch(/MARKER-/);
    expectValidEntry(entry);
  });

  it("a value that makes the summarizer throw drops only that step and does not throw", async () => {
    const h = setup();
    const exotic = {
      get boom(): string {
        throw new Error("MARKER-GETTER-ERROR");
      },
    };
    h.recorder.record(step(0));
    expect(() =>
      h.recorder.record({ type: "tool_call", content: "x", input: exotic }),
    ).not.toThrow();
    expect(() =>
      h.recorder.record({ type: "tool_call", content: "y", output: exotic }),
    ).not.toThrow();
    h.recorder.record(step(1));
    await h.recorder.close();

    expect(stepsOf(h.calls)).toEqual([0, 1]);
    expect(h.calls.flat().map((e) => e.content)).toEqual(["step 0", "step 1"]);
    const stats = h.recorder.stats();
    expect(stats).toEqual({ recorded: 4, sent: 2, rejected: 0, dropped: 2 });
    expect(inspect(h.logs, { depth: 10 })).not.toContain("MARKER-GETTER-ERROR");
  });

  it("a clock or a step that cannot be read drops only that step", async () => {
    let bad = true;
    const h = setup({
      now: () => (bad ? new Date(Number.NaN) : FIXED_NOW),
    });
    expect(() => h.recorder.record(step(0))).not.toThrow();
    bad = false;
    expect(() => h.recorder.record({ type: "nonsense" } as unknown as TraceStep)).not.toThrow();
    expect(() => h.recorder.record(null as unknown as TraceStep)).not.toThrow();
    h.recorder.record(step(1));
    await h.recorder.close();
    expect(h.calls.flat().map((e) => e.step)).toEqual([0]);
    expect(h.recorder.stats()).toEqual({ recorded: 4, sent: 1, rejected: 0, dropped: 3 });
  });

  it("an attempt that is not an integer >= 1 is written as 1", async () => {
    const h = setup({ attempt: 0 });
    h.recorder.record(step(0));
    await h.recorder.close();
    expect(h.calls.flat()[0]!.attempt).toBe(1);
    expectValidEntry(h.calls.flat()[0]);
  });
});

describe("record(): no entry is larger than 16 KB", () => {
  // Three-byte characters, an accent and an emoji: about 2.9 UTF-8 bytes per
  // character, so the summaries' 2,000-character cap is far from 2,000 bytes.
  const heavyPattern = "€".repeat(18) + "é" + "🙂"; // 21 UTF-16 units, 60 bytes
  const heavyValue = Array.from({ length: 10 }, () => heavyPattern.repeat(21));

  it("shortens output first and the entry stays valid", async () => {
    const h = setup();
    const content = "€".repeat(2000);
    const raw = {
      step: 0,
      attempt: 1,
      timestamp: FIXED_NOW.toISOString(),
      type: "tool_call",
      content,
      input: summarize(heavyValue, "summary"),
      output: summarize(heavyValue, "summary"),
    };
    // Without the shortening this entry would not fit.
    expect(entryBytes(raw)).toBeGreaterThan(16 * 1024);

    h.recorder.record({ type: "tool_call", content, input: heavyValue, output: heavyValue });
    await h.recorder.close();

    const [entry] = h.calls.flat();
    expectValidEntry(entry);
    expect(entry!.input).toEqual(raw.input);
    expect(entry!.output).toEqual({ truncated: true });
    expect(entry!.content).toBe(content);
  });

  it("then input, when output alone is not enough", async () => {
    const h = setup();
    // Control characters take six bytes each once escaped in JSON.
    const content = "\u0001".repeat(1990) + "🙂🙂🙂🙂🙂";
    h.recorder.record({ type: "tool_call", content, input: heavyValue, output: heavyValue });
    await h.recorder.close();

    const [entry] = h.calls.flat();
    expectValidEntry(entry);
    expect(entry!.output).toEqual({ truncated: true });
    expect(entry!.input).toEqual({ truncated: true });
    expect(entry!.content).toBe(content);
  });
});

// ---------------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------------

describe("batches", () => {
  it("a batch goes out when 20 entries are waiting", async () => {
    const h = setup();
    recordMany(h, 0, 19);
    await flush();
    expect(h.calls).toHaveLength(0);
    h.recorder.record(step(19));
    await flush();
    expect(h.calls).toHaveLength(1);
    expect(stepsOf(h.calls)).toEqual(range(0, 20));
    await h.recorder.close();
  });

  it("a batch goes out 2 seconds after the first waiting entry", async () => {
    const h = setup();
    h.recorder.record(step(0));
    await vi.advanceTimersByTimeAsync(1000);
    h.recorder.record(step(1));
    await vi.advanceTimersByTimeAsync(999);
    expect(h.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(1);
    expect(stepsOf(h.calls)).toEqual([0, 1]);
    // Nothing waiting: no new batch.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls).toHaveLength(1);
    await h.recorder.close();
  });

  it("close() sends what is left", async () => {
    const h = setup();
    recordMany(h, 0, 3);
    expect(h.calls).toHaveLength(0);
    await h.recorder.close();
    expect(stepsOf(h.calls)).toEqual([0, 1, 2]);
    expect(h.recorder.stats()).toEqual({ recorded: 3, sent: 3, rejected: 0, dropped: 0 });
  });

  it("one batch in flight at a time, in order; more than 100 waiting are split", async () => {
    const gate = deferred<SendResult>();
    const h = setup({}, () => gate.promise);
    recordMany(h, 0, 20);
    await flush();
    expect(h.calls).toHaveLength(1);

    recordMany(h, 20, 150);
    await vi.advanceTimersByTimeAsync(3000);
    // Still one call: the first batch has not answered.
    expect(h.calls).toHaveLength(1);

    h.setSend(acceptAll);
    gate.resolve({ accepted: 20, rejected: 0 });
    await flush();

    expect(h.calls.map((b) => b.length)).toEqual([20, 100, 50]);
    expect(stepsOf(h.calls)).toEqual(range(0, 170));
    expect(h.maxConcurrent()).toBe(1);
    await h.recorder.close();
    expectInvariant(h.recorder.stats());
  });

  it("a batch over 512 KB is split, order kept", async () => {
    const gate = deferred<SendResult>();
    const h = setup({}, () => gate.promise);
    const big: Partial<TraceStep> = {
      type: "tool_call",
      content: "€".repeat(2000),
      input: Array.from({ length: 10 }, () => "€".repeat(450)),
    };
    recordMany(h, 0, 20, big);
    await flush();
    recordMany(h, 20, 60, big);
    h.setSend(acceptAll);
    gate.resolve({ accepted: 20, rejected: 0 });
    await h.recorder.close();

    const later = h.calls.slice(1);
    expect(later.length).toBeGreaterThan(1);
    for (const batch of h.calls) {
      expect(Buffer.byteLength(JSON.stringify({ traces: batch }), "utf8")).toBeLessThanOrEqual(
        512 * 1024,
      );
    }
    expect(stepsOf(h.calls)).toEqual(range(0, 80));
    expect(h.recorder.stats()).toEqual({ recorded: 80, sent: 80, rejected: 0, dropped: 0 });
  });
});

// ---------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------

describe("caps", () => {
  it("a full queue drops the newest steps, which take no step number", async () => {
    const gate = deferred<SendResult>();
    const h = setup({}, () => gate.promise);
    recordMany(h, 0, 20);
    await flush();
    expect(h.calls).toHaveLength(1);

    recordMany(h, 20, 250);
    expect(h.recorder.stats()).toEqual({ recorded: 270, sent: 0, rejected: 0, dropped: 50 });

    h.setSend(acceptAll);
    gate.resolve({ accepted: 20, rejected: 0 });
    await h.recorder.close();

    expect(stepsOf(h.calls)).toEqual(range(0, 220));
    // The kept steps are the oldest ones.
    expect(h.calls.flat().at(-1)!.content).toBe("step 219");
    expect(h.recorder.stats()).toEqual({ recorded: 270, sent: 220, rejected: 0, dropped: 50 });
  });

  it("a batch back for its retry is kept; the newest waiting steps make room", async () => {
    const gate = deferred<SendResult>();
    const h = setup({}, () => gate.promise);
    recordMany(h, 0, 20);
    await flush();
    recordMany(h, 20, 200);
    expect(h.recorder.stats().dropped).toBe(0);

    h.setSend(acceptAll);
    gate.reject(new TraceSendError(503));
    await flush();
    // 20 back in front + 200 waiting: the 20 newest go.
    expect(h.recorder.stats().dropped).toBe(20);

    await h.recorder.close();
    expect(stepsOf(h.delivered)).toEqual(range(0, 200));
    expect(h.recorder.stats()).toEqual({ recorded: 220, sent: 200, rejected: 0, dropped: 20 });
  });

  it("at most 500 entries per recorder", async () => {
    const h = setup();
    for (let chunk = 0; chunk < 30; chunk++) {
      recordMany(h, chunk * 20, 20);
      await flush();
    }
    await h.recorder.close();
    expect(stepsOf(h.calls)).toEqual(range(0, 500));
    expect(h.recorder.stats()).toEqual({ recorded: 600, sent: 500, rejected: 0, dropped: 100 });
  });
});

// ---------------------------------------------------------------------------
// Failures and retry
// ---------------------------------------------------------------------------

describe("failures", () => {
  it("fails once, passes on the retry: order kept, nothing duplicated or lost", async () => {
    let failures = 1;
    const h = setup({}, (entries) => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new TraceSendError(undefined));
      }
      return acceptAll(entries);
    });
    recordMany(h, 0, 20);
    await flush();
    expect(h.calls).toHaveLength(1);
    expect(h.delivered).toHaveLength(0);

    // New steps arrive after the failure; the failed batch stays in front.
    recordMany(h, 20, 5);
    await flush();
    // The failure does not loop: no new call until the next trigger.
    expect(h.calls).toHaveLength(2);
    expect(stepsOf([h.calls[1]!])).toEqual(range(0, 20));

    await h.recorder.close();
    expect(stepsOf(h.delivered)).toEqual(range(0, 25));
    expect(h.recorder.stats()).toEqual({ recorded: 25, sent: 25, rejected: 0, dropped: 0 });
  });

  it("a failed batch waits for the next trigger (timer), not a tight loop", async () => {
    let failures = 1;
    const h = setup({}, (entries) => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new TraceSendError(503));
      }
      return acceptAll(entries);
    });
    recordMany(h, 0, 20);
    await flush();
    await flush();
    expect(h.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.calls).toHaveLength(2);
    expect(stepsOf(h.delivered)).toEqual(range(0, 20));
    await h.recorder.close();
  });

  it("fails twice: the batch is dropped and counted", async () => {
    const h = setup({}, () => Promise.reject(new TraceSendError(500)));
    recordMany(h, 0, 20);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.calls).toHaveLength(2);
    expect(h.recorder.stats()).toEqual({ recorded: 20, sent: 0, rejected: 0, dropped: 20 });
    // Nothing left to retry.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls).toHaveLength(2);
    await h.recorder.close();
    expect(h.calls).toHaveLength(2);
    expectInvariant(h.recorder.stats());
  });

  it("a 4xx is not retried", async () => {
    const h = setup({}, () => Promise.reject(new TraceSendError(422)));
    recordMany(h, 0, 20);
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    await h.recorder.close();
    expect(h.calls).toHaveLength(1);
    expect(h.recorder.stats()).toEqual({ recorded: 20, sent: 0, rejected: 0, dropped: 20 });
  });

  it("a 5xx is retried", async () => {
    let failures = 1;
    const h = setup({}, (entries) => {
      if (failures-- > 0) return Promise.reject(new TraceSendError(502));
      return acceptAll(entries);
    });
    recordMany(h, 0, 3);
    await h.recorder.close();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0]).toEqual(h.calls[1]);
    expect(h.recorder.stats()).toEqual({ recorded: 3, sent: 3, rejected: 0, dropped: 0 });
  });

  it("rejected > 0 warns once with the counts and is not resent", async () => {
    const h = setup({}, (entries) => ({ accepted: entries.length - 2, rejected: 2 }));
    recordMany(h, 0, 5);
    await h.recorder.close();
    expect(h.calls).toHaveLength(1);
    const warns = h.logs.filter((l) => l.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.obj).toMatchObject({ execution_id: EXECUTION_ID, accepted: 3, rejected: 2 });
    expect(h.recorder.stats()).toEqual({ recorded: 5, sent: 5, rejected: 2, dropped: 0 });
  });

  it("a send that throws synchronously never escapes", async () => {
    const h = setup({}, () => {
      throw new Error("sync boom");
    });
    recordMany(h, 0, 20);
    await flush();
    await expect(h.recorder.close()).resolves.toBeUndefined();
    expect(h.calls).toHaveLength(2);
    expect(h.recorder.stats()).toEqual({ recorded: 20, sent: 0, rejected: 0, dropped: 20 });
  });
});

// ---------------------------------------------------------------------------
// close()
// ---------------------------------------------------------------------------

describe("close()", () => {
  it("settles when send never answers, and counts what was left as dropped", async () => {
    const h = setup({}, () => new Promise<SendResult>(() => {}));
    recordMany(h, 0, 25);
    await flush();
    expect(h.calls).toHaveLength(1);

    let settled = false;
    const closing = h.recorder.close().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await closing;
    expect(settled).toBe(true);
    const stats = h.recorder.stats();
    expect(stats.sent).toBe(0);
    expect(stats.dropped).toBe(25);
    expectInvariant(stats);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles within a bounded time when send never answers", async () => {
    const h = setup({}, () => new Promise<SendResult>(() => {}));
    recordMany(h, 0, 3);
    let settled = false;
    void h.recorder.close().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(settled).toBe(true);
    expect(h.recorder.stats()).toEqual({ recorded: 3, sent: 0, rejected: 0, dropped: 3 });
  });

  it("calling close() twice is safe", async () => {
    const h = setup();
    recordMany(h, 0, 3);
    const first = h.recorder.close();
    const second = h.recorder.close();
    await Promise.all([first, second]);
    await h.recorder.close();
    expect(h.calls).toHaveLength(1);
    expect(h.logs.filter((l) => l.level === "info")).toHaveLength(1);
  });

  it("record() after close() does nothing", async () => {
    const h = setup();
    h.recorder.record(step(0));
    await h.recorder.close();
    h.recorder.record(step(1));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls).toHaveLength(1);
    expect(h.recorder.stats()).toEqual({ recorded: 1, sent: 1, rejected: 0, dropped: 0 });
  });

  it("nothing recorded: no send and no log", async () => {
    const h = setup();
    await h.recorder.close();
    expect(h.calls).toHaveLength(0);
    expect(h.logs).toHaveLength(0);
    expect(h.recorder.stats()).toEqual({ recorded: 0, sent: 0, rejected: 0, dropped: 0 });
  });

  it("ends with one info line holding the counts", async () => {
    const h = setup({ attempt: 2 });
    recordMany(h, 0, 4);
    await h.recorder.close();
    const infos = h.logs.filter((l) => l.level === "info");
    expect(infos).toHaveLength(1);
    expect(infos[0]!.obj).toEqual({
      execution_id: EXECUTION_ID,
      attempt: 2,
      recorded: 4,
      sent: 4,
      rejected: 0,
      dropped: 0,
    });
  });

  it("the timer is unref'd and nothing stays scheduled after close()", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const unrefCalls = vi.fn();
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const timer = realSetTimeout(fn, ms);
      const unref = timer.unref.bind(timer);
      timer.unref = () => {
        unrefCalls();
        return unref();
      };
      return timer;
    }) as unknown as typeof setTimeout);

    const h = setup({}, () => new Promise<SendResult>(() => {}));
    h.recorder.record(step(0));
    expect(spy).toHaveBeenCalled();
    expect(unrefCalls).toHaveBeenCalledTimes(spy.mock.calls.length);
    await vi.advanceTimersByTimeAsync(2000);
    // The guard of the batch in flight is a timer too, also unref'd.
    expect(unrefCalls).toHaveBeenCalledTimes(spy.mock.calls.length);

    const closing = h.recorder.close();
    await vi.advanceTimersByTimeAsync(20_000);
    await closing;
    expect(unrefCalls).toHaveBeenCalledTimes(spy.mock.calls.length);
    expect(vi.getTimerCount()).toBe(0);
    spy.mockRestore();
  });

  it("the stats invariant holds after a mix of outcomes", async () => {
    let call = 0;
    const h = setup({}, (entries) => {
      call += 1;
      if (call === 1) return Promise.reject(new TraceSendError(400));
      if (call === 2) return { accepted: entries.length - 1, rejected: 1 };
      if (call === 3) return Promise.reject(new TraceSendError(undefined));
      return acceptAll(entries);
    });
    recordMany(h, 0, 20);
    await flush();
    recordMany(h, 20, 20);
    await flush();
    recordMany(h, 40, 7);
    h.recorder.record({
      type: "llm",
      content: "x",
      input: {
        get a(): never {
          throw new Error("x");
        },
      },
    });
    await vi.advanceTimersByTimeAsync(2000);
    await h.recorder.close();
    const stats = h.recorder.stats();
    expectInvariant(stats);
    expect(stats).toEqual({ recorded: 48, sent: 27, rejected: 1, dropped: 21 });
  });
});

// ---------------------------------------------------------------------------
// Logs carry no content and no token
// ---------------------------------------------------------------------------

describe("logs carry no entry content and no token", () => {
  const MARKERS = [
    "MARKER-CONTENT-123",
    "MARKER-NAME-123",
    "MARKER-MODEL-123",
    "MARKER-INPUT-123",
    "MARKER-OUTPUT-123",
  ];

  function markedStep(i: number): TraceStep {
    return {
      type: "tool_call",
      content: `MARKER-CONTENT-123 ${i}`,
      name: "MARKER-NAME-123",
      model: "MARKER-MODEL-123",
      input: { q: "MARKER-INPUT-123" },
      output: { r: "MARKER-OUTPUT-123" },
    };
  }

  /** An error whose message and fields echo the batch and the token. */
  function leakyError(entries: TraceEntry[], status?: number): Error {
    const err = new Error(`failed ${TOKEN} ${JSON.stringify(entries)}`) as Error & {
      status?: number;
      body?: string;
    };
    if (status !== undefined) err.status = status;
    err.body = JSON.stringify(entries);
    return err;
  }

  const failures: Array<[string, SendImpl]> = [
    [
      "sync throw",
      (e) => {
        throw leakyError(e);
      },
    ],
    ["network rejection", (e) => Promise.reject(leakyError(e))],
    ["5xx with body", (e) => Promise.reject(leakyError(e, 503))],
    ["4xx with body", (e) => Promise.reject(leakyError(e, 401))],
    ["never settles", () => new Promise<SendResult>(() => {})],
    ["rejected entries", (e) => ({ accepted: 0, rejected: e.length })],
    ["malformed answer", () => undefined as unknown as SendResult],
  ];

  it.each(failures)("%s", async (_label, impl) => {
    for (const mode of ["summary", "none"] as TraceContentMode[]) {
      const h = setup({ contentMode: mode }, impl);
      for (let i = 0; i < 230; i++) h.recorder.record(markedStep(i));
      h.recorder.record({
        type: "tool_call",
        content: "MARKER-CONTENT-123",
        input: {
          get boom(): string {
            throw new Error("MARKER-INPUT-123");
          },
        },
      });
      await vi.advanceTimersByTimeAsync(2000);
      const closing = h.recorder.close();
      await vi.advanceTimersByTimeAsync(60_000);
      await closing;

      expect(h.logs.length).toBeGreaterThan(0);
      const everything = inspect(h.logs, { depth: 20, showHidden: true });
      for (const marker of [...MARKERS, TOKEN]) expect(everything).not.toContain(marker);
      for (const line of h.logs) {
        expect(line.obj).not.toBeInstanceOf(Error);
        for (const value of Object.values(line.obj as Record<string, unknown>)) {
          expect(["string", "number", "boolean"]).toContain(typeof value);
        }
      }
      expectInvariant(h.recorder.stats());
    }
  });
});

describe("types", () => {
  it("a pino logger fits TraceRecorderLogger", () => {
    const logger: TraceRecorderLogger = pino({ enabled: false });
    expect(typeof logger.info).toBe("function");
  });
});
