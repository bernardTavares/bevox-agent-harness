import { describe, expect, it } from "vitest";

import { LLM_ROLES } from "../../../../src/integration/llm/llm-call.js";
import {
  describeModelRouting,
  parseModelRouting,
  resolveRoute,
} from "../../../../src/integration/llm/model-routing.js";

const STRONG = "openai/vendor/strong-model";
const LIGHT = "openai/vendor/light-model";

describe("parseModelRouting", () => {
  it("means no routing when the value is absent or blank", () => {
    expect(parseModelRouting(undefined)).toEqual({});
    expect(parseModelRouting("   ")).toEqual({});
  });

  it("reads a route per role and a default", () => {
    const routing = parseModelRouting(
      JSON.stringify({
        default: { reasoning_effort: "none" },
        plan: { model: STRONG, reasoning_effort: "high", max_tokens: 8000 },
        classify: { model: LIGHT },
      }),
    );
    expect(routing.plan).toEqual({ model: STRONG, reasoning_effort: "high", max_tokens: 8000 });
    expect(routing.classify).toEqual({ model: LIGHT });
    expect(routing.default).toEqual({ reasoning_effort: "none" });
  });

  it("accepts a route for every role", () => {
    for (const role of LLM_ROLES) {
      const routing = parseModelRouting(JSON.stringify({ [role]: { max_tokens: 100 } }));
      expect(routing[role]).toEqual({ max_tokens: 100 });
    }
  });

  it.each([
    ["text that is not JSON", "{plan:", /not valid JSON/],
    ["a role that does not exist", JSON.stringify({ summarize: { model: LIGHT } }), /is invalid/],
    ["a model in the default route", JSON.stringify({ default: { model: LIGHT } }), /is invalid/],
    ["a model id outside the policy", JSON.stringify({ plan: { model: "x:free" } }), /is invalid/],
    [
      "a model with no provider prefix",
      JSON.stringify({ plan: { model: "strong-model" } }),
      /needs a provider prefix/,
    ],
    ["an effort that does not exist", JSON.stringify({ plan: { reasoning_effort: "huge" } }), /is invalid/],
    ["an empty route", JSON.stringify({ plan: {} }), /is invalid/],
    ["a limit that is not positive", JSON.stringify({ plan: { max_tokens: 0 } }), /is invalid/],
    ["a field that does not exist", JSON.stringify({ plan: { temperature: 1 } }), /is invalid/],
  ])("refuses %s", (_label, raw, message) => {
    expect(() => parseModelRouting(raw)).toThrow(message);
    expect(() => parseModelRouting(raw)).toThrow(/^LLM_MODEL_ROUTING /);
  });
});

describe("resolveRoute", () => {
  const routing = parseModelRouting(
    JSON.stringify({
      default: { reasoning_effort: "none", max_tokens: 2000 },
      plan: { model: STRONG, reasoning_effort: "high" },
      execute: { model: LIGHT },
    }),
  );

  it("gives the role's own settings over the default ones, field by field", () => {
    expect(resolveRoute(routing, "plan")).toEqual({
      model: STRONG,
      reasoningEffort: "high",
      maxTokens: 2000,
    });
    expect(resolveRoute(routing, "execute")).toEqual({
      model: LIGHT,
      reasoningEffort: "none",
      maxTokens: 2000,
    });
  });

  it("gives only the default settings to a role with no route and to a call with no role", () => {
    const expected = { model: undefined, reasoningEffort: "none", maxTokens: 2000 };
    expect(resolveRoute(routing, "classify")).toEqual(expected);
    expect(resolveRoute(routing, undefined)).toEqual(expected);
  });

  it("gives nothing when there is no routing", () => {
    expect(resolveRoute({}, "plan")).toEqual({
      model: undefined,
      reasoningEffort: undefined,
      maxTokens: undefined,
    });
  });
});

describe("describeModelRouting", () => {
  it("says off when there is no routing", () => {
    expect(describeModelRouting({})).toBe("off");
  });

  it("lists the routes in one line", () => {
    const routing = parseModelRouting(
      JSON.stringify({
        default: { reasoning_effort: "none" },
        plan: { model: STRONG, reasoning_effort: "high", max_tokens: 8000 },
      }),
    );
    expect(describeModelRouting(routing)).toBe(
      `default: effort none; plan: ${STRONG}, effort high, max 8000`,
    );
  });
});
