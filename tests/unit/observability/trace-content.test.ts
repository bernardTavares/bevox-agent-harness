import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  cutText,
  maskSensitive,
  summarize,
  type TraceContentMode,
} from "../../../src/observability/trace-content.js";
import { resetEnvCacheForTests } from "../../../src/config/env.js";
import { getHarnessConfig } from "../../../src/config/harness-config.js";

const REDACTED = "[REDACTED]";
const DEEP = "[…]";
const CIRCULAR = "[Circular]";

/** Every fake personal or secret value used below, to scan the output for. */
const FAKE_VALUES = [
  "+00 00 00000-0000",
  "fulano@example.com",
  "000.000.000-00",
  "test-key-not-real",
  "test-execution-token",
  "changeme",
  "Bearer test-token",
  "Fulano de Tal",
];

function sensitiveRecord() {
  return {
    phone: "+00 00 00000-0000",
    email: "fulano@example.com",
    document_number: "000.000.000-00",
    apiKey: "test-key-not-real",
    execution_token: "test-execution-token",
    password: "changeme",
    Authorization: "Bearer test-token",
    fullName: "Fulano de Tal",
  };
}

function nestedSensitive() {
  return {
    ...sensitiveRecord(),
    content: "ordinary text",
    usage: { prompt_tokens: 12, total_tokens: 30 },
    customer: {
      ...sensitiveRecord(),
      contacts: [sensitiveRecord(), { note: "kept", details: sensitiveRecord() }],
    },
    list: [[sensitiveRecord()]],
  };
}

function expectFullyMasked(value: unknown): void {
  const text = JSON.stringify(value);
  for (const fake of FAKE_VALUES) {
    expect(text, `leaked ${fake}`).not.toContain(fake);
  }
}

/** Builds { a: { a: ... { a: leaf } } } with `levels` keys between the root and the leaf. */
function chain(levels: number, leaf: unknown): unknown {
  let value: unknown = leaf;
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
}

/** Follows `levels` keys named `a` from the root. */
function follow(value: unknown, levels: number): unknown {
  let current: unknown = value;
  for (let i = 0; i < levels; i++) current = (current as Record<string, unknown>).a;
  return current;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("maskSensitive", () => {
  it("masks every sensitive field at every level, inside arrays too", () => {
    const out = maskSensitive(nestedSensitive()) as ReturnType<typeof nestedSensitive>;
    expectFullyMasked(out);
    expect(out.phone).toBe(REDACTED);
    expect(out.Authorization).toBe(REDACTED);
    expect(out.customer.fullName).toBe(REDACTED);
    expect(out.customer.contacts[0]!.email).toBe(REDACTED);
    const second = out.customer.contacts[1] as { note: string; details: Record<string, unknown> };
    expect(second.note).toBe("kept");
    expect(second.details.apiKey).toBe(REDACTED);
    expect(out.list[0]![0]!.document_number).toBe(REDACTED);
  });

  it("masks whatever the value is: number, object, array, null", () => {
    const out = maskSensitive({
      phone: 0,
      email: { primary: "fulano@example.com" },
      token: ["test-token"],
      password: null,
      secret: true,
    });
    expect(out).toEqual({
      phone: REDACTED,
      email: REDACTED,
      token: REDACTED,
      password: REDACTED,
      secret: REDACTED,
    });
  });

  it("keeps an ordinary field named content or response", () => {
    expect(maskSensitive({ content: "hello", response: "hi" })).toEqual({
      content: "hello",
      response: "hi",
    });
  });

  it("keeps token counts such as prompt_tokens", () => {
    expect(maskSensitive({ prompt_tokens: 10, total_tokens: 20, token: "test-token" })).toEqual({
      prompt_tokens: 10,
      total_tokens: 20,
      token: REDACTED,
    });
  });

  it("does not change the value it receives and returns a copy", () => {
    const input = nestedSensitive();
    const before = structuredClone(input);
    const out = maskSensitive(input);
    expect(input).toEqual(before);
    expect(out).not.toBe(input);
  });

  it("works on a deeply frozen value", () => {
    const input = deepFreeze(nestedSensitive());
    expect(() => maskSensitive(input)).not.toThrow();
    expectFullyMasked(maskSensitive(input));
  });

  it("is pure: same input, same output", () => {
    const input = nestedSensitive();
    expect(maskSensitive(input)).toEqual(maskSensitive(input));
  });

  it("returns primitives as they are", () => {
    expect(maskSensitive(null)).toBeNull();
    expect(maskSensitive(undefined)).toBeUndefined();
    expect(maskSensitive(42)).toBe(42);
    expect(maskSensitive(false)).toBe(false);
    expect(maskSensitive("text")).toBe("text");
  });

  it("keeps values down to depth 8 and replaces deeper ones", () => {
    const out = maskSensitive(chain(12, "leaf"));
    // Depth counts keys from the root: the root is depth 0. The value at
    // depth 8 is kept; what it holds (depth 9) is replaced.
    expect(follow(out, 8)).toEqual({ a: DEEP });
    expect(follow(out, 9)).toBe(DEEP);
    // A value at depth exactly 8 is kept.
    expect(follow(maskSensitive(chain(8, "leaf")), 8)).toBe("leaf");
    // Arrays count as a level too.
    const arrays = maskSensitive([[[[[[[[["leaf"]]]]]]]]]);
    expect(JSON.stringify(arrays)).toBe(`[[[[[[[[["${DEEP}"]]]]]]]]]`);
  });

  it("never loops on a cycle", () => {
    const node: Record<string, unknown> = { name: "loop", phone: "+00 00 00000-0000" };
    node.self = node;
    node.list = [node, { back: node }];
    const out = maskSensitive(node) as Record<string, unknown>;
    expect(out.self).toBe(CIRCULAR);
    expect(out.phone).toBe(REDACTED);
    expect(out.list).toEqual([CIRCULAR, { back: CIRCULAR }]);
    expect(() => JSON.stringify(out)).not.toThrow();
  });

  it("copies a shared, non-circular reference each time it appears", () => {
    const shared = { value: 1 };
    expect(maskSensitive({ a: shared, b: shared })).toEqual({ a: { value: 1 }, b: { value: 1 } });
  });

  it("survives depth 10,000, 100,000 items and a 1 MB string", () => {
    expect(() => maskSensitive(chain(10_000, "leaf"))).not.toThrow();
    const many = Array.from({ length: 100_000 }, (_, i) => ({ i, email: "fulano@example.com" }));
    const out = maskSensitive(many) as Array<Record<string, unknown>>;
    expect(out).toHaveLength(100_000);
    expect(out[99_999]).toEqual({ i: 99_999, email: REDACTED });
    const big = "x".repeat(1024 * 1024);
    expect(maskSensitive({ text: big })).toEqual({ text: big });
  });
});

describe("cutText", () => {
  it("returns text at or below the limit unchanged", () => {
    expect(cutText("", 5)).toBe("");
    expect(cutText("abc", 5)).toBe("abc");
    expect(cutText("abcde", 5)).toBe("abcde");
  });

  it("cuts longer text and ends it with an ellipsis, within the limit", () => {
    const out = cutText("abcdefghij", 5);
    expect(out).toBe("abcd…");
    expect(out.length).toBe(5);
  });

  it("drops an emoji whole when only half of it would fit", () => {
    const text = "a".repeat(498) + "😀" + "bbb";
    const out = cutText(text, 500);
    expect(out).toBe("a".repeat(498) + "…");
    expect(out.length).toBeLessThanOrEqual(500);
  });

  it("keeps an emoji whole when it fits", () => {
    const text = "a".repeat(497) + "😀" + "bbb";
    const out = cutText(text, 500);
    expect(out).toBe("a".repeat(497) + "😀…");
    expect(out.length).toBe(500);
  });

  it("returns a text of exactly the limit unchanged even if it ends in an emoji", () => {
    const text = "a".repeat(498) + "😀";
    expect(cutText(text, 500)).toBe(text);
  });

  it("returns an empty string when the limit leaves no room", () => {
    expect(cutText("abc", 0)).toBe("");
    expect(cutText("abc", 1)).toBe("…");
  });
});

describe("summarize", () => {
  it("returns undefined in none mode, whatever the value", () => {
    expect(summarize(nestedSensitive(), "none")).toBeUndefined();
    expect(summarize("text", "none")).toBeUndefined();
  });

  it("keeps undefined as undefined", () => {
    expect(summarize(undefined, "summary")).toBeUndefined();
  });

  it("keeps small JSON values as they are", () => {
    expect(summarize(null, "summary")).toBeNull();
    expect(summarize(3, "summary")).toBe(3);
    expect(summarize(true, "summary")).toBe(true);
    expect(summarize("short", "summary")).toBe("short");
    expect(summarize({ data: "2026-04-06", slots: [9, 14] }, "summary")).toEqual({
      data: "2026-04-06",
      slots: [9, 14],
    });
  });

  it("masks every sensitive field", () => {
    const out = summarize(nestedSensitive(), "summary");
    expectFullyMasked(out);
    expect(JSON.stringify(out)).toContain("ordinary text");
  });

  it("cuts every string at 500 characters", () => {
    const out = summarize({ note: "y".repeat(800), list: ["z".repeat(501)] }, "summary") as {
      note: string;
      list: string[];
    };
    expect(out.note).toBe("y".repeat(499) + "…");
    expect(out.list[0]).toBe("z".repeat(499) + "…");
    expect(summarize("w".repeat(500), "summary")).toBe("w".repeat(500));
  });

  it("keeps 20 fields per object and counts the rest under the key …", () => {
    const input: Record<string, number> = {};
    for (let i = 0; i < 25; i++) input[`f${i}`] = i;
    const out = summarize(input, "summary") as Record<string, number>;
    const expected: Record<string, number> = {};
    for (let i = 0; i < 20; i++) expected[`f${i}`] = i;
    expected["…"] = 5;
    expect(out).toEqual(expected);
  });

  it("keeps an object of exactly 20 fields whole", () => {
    const input: Record<string, number> = {};
    for (let i = 0; i < 20; i++) input[`f${i}`] = i;
    expect(summarize(input, "summary")).toEqual(input);
  });

  it("keeps 20 items per array and counts the rest in a last item", () => {
    const input = Array.from({ length: 23 }, (_, i) => i);
    const out = summarize(input, "summary") as unknown[];
    expect(out).toEqual([...input.slice(0, 20), "… +3 items"]);
    expect(summarize(input.slice(0, 20), "summary")).toEqual(input.slice(0, 20));
  });

  it("turns values JSON cannot carry into labels or drops them, without throwing", () => {
    const fn = () => 1;
    const out = summarize(
      {
        fn,
        sym: Symbol("s"),
        big: BigInt(12),
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        undef: undefined,
        when: new Date("2026-01-02T03:04:05.000Z"),
        invalidDate: new Date("not a date"),
        list: [undefined, fn, Symbol("t")],
      },
      "summary",
    );
    expect(out).toEqual({
      fn: "[Function]",
      sym: "[Symbol]",
      big: "12",
      nan: null,
      inf: null,
      when: "2026-01-02T03:04:05.000Z",
      invalidDate: null,
      list: [null, "[Function]", "[Symbol]"],
    });
    expect(Object.keys(out as object)).not.toContain("undef");
    expect(summarize(fn, "summary")).toBe("[Function]");
    expect(summarize(BigInt(7), "summary")).toBe("7");
  });

  it("replaces a cycle and values deeper than 8 levels", () => {
    const node: Record<string, unknown> = { name: "loop" };
    node.self = node;
    expect(summarize(node, "summary")).toEqual({ name: "loop", self: CIRCULAR });
    const deep = summarize(chain(12, "leaf"), "summary");
    expect(follow(deep, 8)).toEqual({ a: DEEP });
    expect(follow(deep, 9)).toBe(DEEP);
  });

  it("returns the truncated form with a preview when the JSON passes 2,000 characters", () => {
    const input = Array.from({ length: 20 }, (_, i) => ({ i, note: "n".repeat(300) }));
    const out = summarize(input, "summary") as { truncated: true; preview: string };
    expect(out.truncated).toBe(true);
    expect(Object.keys(out).sort()).toEqual(["preview", "truncated"]);
    expect(out.preview.length).toBeLessThanOrEqual(1900);
    expect(out.preview.endsWith("…")).toBe(true);
    expect(out.preview.startsWith('[{"i":0,"note":"nnn')).toBe(true);
    const text = JSON.stringify(out);
    expect(JSON.parse(text)).toEqual(out);
    expect(text.length).toBeLessThanOrEqual(2000);
  });

  it("never shows a masked value in the preview", () => {
    const input = Array.from({ length: 20 }, () => ({
      ...sensitiveRecord(),
      note: "n".repeat(200),
    }));
    const out = summarize(input, "summary") as { truncated: true; preview: string };
    expect(out.truncated).toBe(true);
    expectFullyMasked(out);
    expect(out.preview).toContain(REDACTED);
  });

  it("keeps the preview within 2,000 characters even when every character needs escaping", () => {
    const input = Array.from({ length: 20 }, () => '"'.repeat(500));
    const out = summarize(input, "summary") as { truncated: true; preview: string };
    expect(out.truncated).toBe(true);
    // Exact bound of the truncated form: the 29 characters of
    // {"truncated":true,"preview":" + at most 1,900 escaped preview
    // characters + the closing "} = 1,931.
    const text = JSON.stringify(out);
    expect(text.length).toBeLessThanOrEqual(1931);
    expect(text.length).toBeGreaterThan(1900);
    expect(out.preview.startsWith('["\\"\\"')).toBe(true);
  });

  it("never ends the preview in half a surrogate pair", () => {
    for (let shift = 0; shift < 4; shift++) {
      const input = ["a".repeat(shift), ...Array.from({ length: 19 }, () => "😀".repeat(250))];
      const out = summarize(input, "summary") as { truncated: true; preview: string };
      expect(out.truncated).toBe(true);
      const beforeEllipsis = out.preview.charCodeAt(out.preview.length - 2);
      expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false);
      expect(out.preview.isWellFormed()).toBe(true);
    }
  });

  it("does not change the value it receives and is pure", () => {
    const input = deepFreeze(nestedSensitive());
    const before = structuredClone(input);
    const a = summarize(input, "summary");
    const b = summarize(input, "summary");
    expect(a).toEqual(b);
    expect(input).toEqual(before);
  });

  it("never throws, always yields valid JSON within 2,000 characters", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.me = cyclic;
    const longItem = "x".repeat(1000);
    const wide: Record<string, string> = {};
    for (let i = 0; i < 5_000; i++) wide[`k${i}`] = "v".repeat(100);
    const inputs: unknown[] = [
      null,
      0,
      -1.5,
      true,
      false,
      "",
      "x".repeat(1024 * 1024),
      chain(10_000, "leaf"),
      Array.from({ length: 100_000 }, (_, i) => i),
      Array.from({ length: 100_000 }, () => longItem),
      cyclic,
      wide,
      nestedSensitive(),
      { ["k".repeat(5_000)]: 1 },
    ];
    for (const input of inputs) {
      const out = summarize(input, "summary");
      const text = JSON.stringify(out);
      expect(typeof text).toBe("string");
      expect(JSON.parse(text)).toEqual(out);
      expect(text.length).toBeLessThanOrEqual(2000);
    }
  });

  it("keeps a DAG with shared references fast", () => {
    let node: unknown = "leaf";
    for (let i = 0; i < 30; i++) node = Array.from({ length: 20 }, () => node);
    const started = Date.now();
    const out = summarize(node, "summary");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(2000);
  });

  it("accepts both modes as a TraceContentMode", () => {
    const modes: TraceContentMode[] = ["summary", "none"];
    expect(modes.map((m) => summarize(1, m))).toEqual([1, undefined]);
  });
});

describe("TRACE_CONTENT setting", () => {
  beforeEach(() => {
    delete process.env.TRACE_CONTENT;
    resetEnvCacheForTests();
  });

  afterEach(() => {
    delete process.env.TRACE_CONTENT;
    resetEnvCacheForTests();
  });

  it("defaults to summary", () => {
    expect(getHarnessConfig().harness.traceContent).toBe("summary");
  });

  it("accepts summary and none", () => {
    process.env.TRACE_CONTENT = "summary";
    expect(getHarnessConfig().harness.traceContent).toBe("summary");
    process.env.TRACE_CONTENT = "none";
    resetEnvCacheForTests();
    expect(getHarnessConfig().harness.traceContent).toBe("none");
  });

  it("fails validation on any other value", () => {
    process.env.TRACE_CONTENT = "full";
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => getHarnessConfig()).toThrow("process.exit(1)");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
