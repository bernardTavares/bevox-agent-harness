import { describe, expect, it } from "vitest";

import {
  AgentProfileError,
  DEFAULT_KNOWLEDGE_MAX_TOKENS,
  resolveExecutionAgent,
} from "../../../../src/agents/profile/resolve.js";

const KNOWN_TOOLS = ["search-faq", "request-human", "create-appointment", "qualify-opportunity"];

function agentConfig(profile: Record<string, unknown> = {}, routing?: Record<string, string>) {
  return {
    system_prompt: "organization prompt",
    agents: {
      attendant: {
        system_prompt: "You are the assistant.",
        tools: ["search-faq", "request-human"],
        ...profile,
      },
    },
    routing: routing ?? { default: "attendant", complaint: "human" },
  };
}

function resolve(intent: string, config: Record<string, unknown> = agentConfig()) {
  return resolveExecutionAgent({ agentConfig: config, intent, knownToolNames: KNOWN_TOOLS });
}

describe("resolveExecutionAgent", () => {
  it("takes the built-in path when the organization has no profiles", () => {
    expect(resolve("question", { system_prompt: "organization prompt" })).toEqual({
      kind: "legacy",
    });
    expect(
      resolveExecutionAgent({
        agentConfig: undefined,
        intent: "question",
        knownToolNames: KNOWN_TOOLS,
      }),
    ).toEqual({ kind: "legacy" });
  });

  it("sends an intent routed to human to a person", () => {
    expect(resolve("complaint")).toEqual({ kind: "human" });
  });

  it("uses routing.default for an intent the table does not list", () => {
    const resolution = resolve("unknown");
    expect(resolution.kind).toBe("profile");
    expect(resolution.kind === "profile" && resolution.name).toBe("attendant");
  });

  it("prefers the destination of the intent over the default", () => {
    const config = {
      system_prompt: "organization prompt",
      agents: {
        attendant: { system_prompt: "A", tools: [] },
        booker: { system_prompt: "B", tools: ["create-appointment"] },
      },
      routing: { default: "attendant", scheduling: "booker" },
    };
    const resolution = resolve("scheduling", config);
    expect(resolution.kind === "profile" && resolution.name).toBe("booker");
    expect(resolution.kind === "profile" && resolution.systemPrompt).toBe("B");
  });

  it("builds a surface agent that does not switch engines and retries a failed step", () => {
    const resolution = resolve("question");
    if (resolution.kind !== "profile") throw new Error("expected a profile");
    expect(resolution.definition).toEqual({
      name: "attendant",
      type: "surface",
      description: 'Agent profile "attendant" from the organization\'s configuration',
      reasoning: {
        default: "react",
        escalation: {
          stepThreshold: Number.POSITIVE_INFINITY,
          parallelThreshold: Number.POSITIVE_INFINITY,
          onFailure: "reflexion",
        },
      },
      permissions: { required: [], optional: ["search-faq", "request-human"], denied: [] },
    });
    expect(resolution.systemPrompt).toBe("You are the assistant.");
    expect(resolution.model).toBeUndefined();
  });

  it("switches engines only when the profile names where to", () => {
    const resolution = resolve(
      "question",
      agentConfig({
        reasoning: {
          default: "react",
          escalation: { escalate_to: "plan-execute", step_threshold: 3, on_failure: "abort" },
        },
      }),
    );
    if (resolution.kind !== "profile") throw new Error("expected a profile");
    expect(resolution.definition.reasoning.escalation).toEqual({
      stepThreshold: 3,
      parallelThreshold: 2,
      escalateTo: "plan-execute",
    });
  });

  it("denies every registered tool the profile does not list", () => {
    const resolution = resolve("question");
    if (resolution.kind !== "profile") throw new Error("expected a profile");
    expect(resolution.deniedTools).toEqual(["create-appointment", "qualify-opportunity"]);
  });

  it("carries the model and the knowledge rule of the profile", () => {
    const resolution = resolve(
      "question",
      agentConfig({
        model: "openai/gpt-4o",
        knowledge: { mode: "auto", intents: ["question"], top_k: 3, on_no_match: "handoff" },
      }),
    );
    if (resolution.kind !== "profile") throw new Error("expected a profile");
    expect(resolution.model).toBe("openai/gpt-4o");
    expect(resolution.knowledge).toEqual({
      mode: "auto",
      intents: ["question"],
      topK: 3,
      minScore: undefined,
      maxTokens: DEFAULT_KNOWLEDGE_MAX_TOKENS,
      onNoMatch: "handoff",
    });
  });

  it("leaves the consult to the model when the profile has no knowledge block", () => {
    const resolution = resolve("question");
    if (resolution.kind !== "profile") throw new Error("expected a profile");
    expect(resolution.knowledge).toEqual({
      mode: "tool",
      intents: undefined,
      topK: undefined,
      minScore: undefined,
      maxTokens: 1000,
      onNoMatch: "answer",
    });
  });

  it("refuses a profile that lists a tool the harness does not have", () => {
    expect(() => resolve("question", agentConfig({ tools: ["search-faq", "read-stars"] }))).toThrow(
      AgentProfileError,
    );
    expect(() => resolve("question", agentConfig({ tools: ["search-faq", "read-stars"] }))).toThrow(
      'Agent profile "attendant" lists tools that are not registered: read-stars',
    );
  });

  it("refuses an invalid set instead of guessing", () => {
    expect(() => resolve("question", agentConfig({}, { default: "seller" }))).toThrow(
      AgentProfileError,
    );
  });
});
