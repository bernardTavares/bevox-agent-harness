import { describe, expect, it } from "vitest";

import { agentConfigSchema } from "../../../../src/agents/profile/schema.js";
import { resolveRoundProfile } from "../../../../src/knowledge/tasks/evaluate-profile.js";

// Invented configuration: no organization, agent or person is real.

/** An `agent_config` the contract accepts: a fixture that it refuses fails the test that wrote it. */
function config(value: Record<string, unknown>) {
  return agentConfigSchema.parse(value);
}

function profile(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { system_prompt: "You answer for the clinic.", tools: [], ...over };
}

/** The consult of a round, whatever the profile says: automatic, for every intent. */
const ALWAYS = { mode: "auto", intents: undefined };

describe("the profile of an evaluation round: with no profiles", () => {
  it("the defaults of the platform answer, with the instructions of the organization", () => {
    const round = resolveRoundProfile(
      config({ system_prompt: "You are the assistant of the clinic." }),
    );

    expect(round).toEqual({
      name: null,
      systemPrompt: "You are the assistant of the clinic.",
      model: undefined,
      // No number of its own: the consult takes the ones of the process.
      knowledge: {
        ...ALWAYS,
        topK: undefined,
        minScore: undefined,
        maxTokens: 1000,
        onNoMatch: "answer",
      },
    });
  });

  it.each([
    ["absent", {}],
    ["not a text", { system_prompt: 42 }],
    ["null", { system_prompt: null }],
  ])("the instructions are empty when system_prompt is %s", (_label, value) => {
    expect(resolveRoundProfile(config(value)).systemPrompt).toBe("");
  });

  it("the model is the default_model of the organization", () => {
    const round = resolveRoundProfile(
      config({ system_prompt: "Hello.", default_model: "openai/gpt-4o" }),
    );

    expect(round.model).toBe("openai/gpt-4o");
    expect(round.name).toBeNull();
  });
});

describe("the profile of an evaluation round: with profiles", () => {
  it("the profile the default key of the routing names, with its instructions, model and numbers", () => {
    const round = resolveRoundProfile(
      config({
        system_prompt: "The instructions of the organization.",
        default_model: "openai/gpt-4o-mini",
        agents: {
          scheduler: profile({ system_prompt: "You book appointments." }),
          attendant: profile({
            system_prompt: "You answer questions.",
            model: "gemini/gemini-2.0-flash",
            knowledge: { mode: "auto", top_k: 3, min_score: 0.7, max_tokens: 400 },
          }),
        },
        routing: { default: "attendant", scheduling: "scheduler" },
      }),
    );

    expect(round).toEqual({
      name: "attendant",
      systemPrompt: "You answer questions.",
      model: "gemini/gemini-2.0-flash",
      knowledge: { ...ALWAYS, topK: 3, minScore: 0.7, maxTokens: 400, onNoMatch: "answer" },
    });
  });

  it("a number the profile does not set falls back as in an execution", () => {
    const round = resolveRoundProfile(
      config({
        agents: { attendant: profile({ knowledge: { mode: "auto", top_k: 8 } }) },
        routing: { default: "attendant" },
      }),
    );

    // top_k of the profile; the minimum score of the process; the budget of the platform.
    expect(round.knowledge).toMatchObject({ topK: 8, minScore: undefined, maxTokens: 1000 });
  });

  it("a profile with no model answers with the default_model of the organization, or with the process default", () => {
    const agents = { attendant: profile() };
    const routing = { default: "attendant" };

    expect(
      resolveRoundProfile(config({ default_model: "openai/gpt-4o", agents, routing })).model,
    ).toBe("openai/gpt-4o");
    expect(resolveRoundProfile(config({ agents, routing })).model).toBeUndefined();
  });

  it("the routed profile is taken even when it has no knowledge block and another one has", () => {
    const round = resolveRoundProfile(
      config({
        agents: {
          attendant: profile({ system_prompt: "You answer questions." }),
          expert: profile({ knowledge: { mode: "auto", top_k: 2 } }),
        },
        routing: { default: "attendant" },
      }),
    );

    expect(round.name).toBe("attendant");
    expect(round.systemPrompt).toBe("You answer questions.");
    expect(round.knowledge).toEqual({
      ...ALWAYS,
      topK: undefined,
      minScore: undefined,
      maxTokens: 1000,
      onNoMatch: "answer",
    });
  });

  it("a round always consults: tool mode, a list of intents and on_no_match change nothing", () => {
    const round = resolveRoundProfile(
      config({
        agents: {
          attendant: profile({
            knowledge: {
              mode: "tool",
              intents: ["complaint"],
              min_score: 0.3,
              on_no_match: "handoff",
            },
          }),
        },
        routing: { default: "attendant" },
      }),
    );

    expect(round.knowledge.mode).toBe("auto");
    expect(round.knowledge.intents).toBeUndefined();
    expect(round.knowledge.minScore).toBe(0.3);
  });

  it("tools are not looked at: a profile that lists a tool no process has is evaluated", () => {
    const round = resolveRoundProfile(
      config({
        agents: {
          attendant: profile({ tools: ["a-tool-nothing-registers", "search-faq"] }),
        },
        routing: { default: "attendant" },
      }),
    );

    expect(round.name).toBe("attendant");
  });

  it("the default goes to a person: the first profile, in the order of agents, that has a knowledge block", () => {
    const round = resolveRoundProfile(
      config({
        system_prompt: "The instructions of the organization.",
        agents: {
          scheduler: profile({ system_prompt: "You book appointments." }),
          attendant: profile({
            system_prompt: "You answer questions.",
            knowledge: { mode: "tool", top_k: 4 },
          }),
          expert: profile({
            system_prompt: "You answer hard questions.",
            knowledge: { mode: "auto" },
          }),
        },
        routing: { default: "human", question: "expert" },
      }),
    );

    // Not the one the intent `question` is routed to: a round routes by no intent.
    expect(round.name).toBe("attendant");
    expect(round.systemPrompt).toBe("You answer questions.");
    expect(round.knowledge).toMatchObject({ mode: "auto", topK: 4 });
  });

  it("the default goes to a person and no profile has a knowledge block: as with no profiles", () => {
    const round = resolveRoundProfile(
      config({
        system_prompt: "The instructions of the organization.",
        default_model: "openai/gpt-4o",
        agents: {
          scheduler: profile({
            system_prompt: "You book appointments.",
            model: "openai/gpt-4o-mini",
          }),
        },
        routing: { default: "human", scheduling: "scheduler" },
      }),
    );

    expect(round).toEqual({
      name: null,
      systemPrompt: "The instructions of the organization.",
      model: "openai/gpt-4o",
      knowledge: {
        ...ALWAYS,
        topK: undefined,
        minScore: undefined,
        maxTokens: 1000,
        onNoMatch: "answer",
      },
    });
  });
});

// The schema of the message refuses these sets, so they never arrive in a
// request. The function reads the object, not the message, and still answers.
describe("the profile of an evaluation round: a set the message would refuse", () => {
  const agents = {
    scheduler: profile({ system_prompt: "You book appointments." }),
    attendant: profile({
      system_prompt: "You answer questions.",
      knowledge: { mode: "auto", min_score: 0.6 },
    }),
  };

  it("is refused by the schema of the message in both cases", () => {
    expect(
      agentConfigSchema.safeParse({ agents, routing: { scheduling: "scheduler" } }).success,
    ).toBe(false);
    expect(agentConfigSchema.safeParse({ agents, routing: { default: "nobody" } }).success).toBe(
      false,
    );
  });

  it("no default key in the routing: the first profile with a knowledge block", () => {
    const round = resolveRoundProfile({ agents, routing: { scheduling: "scheduler" } });

    expect(round.name).toBe("attendant");
    expect(round.knowledge).toMatchObject({ mode: "auto", minScore: 0.6 });
  });

  it("a default that names no profile: the first profile with a knowledge block", () => {
    const round = resolveRoundProfile({ agents, routing: { default: "nobody" } });

    expect(round.name).toBe("attendant");
    expect(round.systemPrompt).toBe("You answer questions.");
  });

  it("a default that names no profile, and no knowledge block anywhere: as with no profiles", () => {
    const round = resolveRoundProfile({
      system_prompt: "The instructions of the organization.",
      agents: { scheduler: agents.scheduler },
      routing: { default: "nobody" },
    });

    expect(round.name).toBeNull();
    expect(round.systemPrompt).toBe("The instructions of the organization.");
  });

  it.each([
    ["agents that is not an object", { agents: "attendant", routing: { default: "attendant" } }],
    ["a profile that is not one", { agents: { attendant: { tools: 3 } }, routing: {} }],
    ["a routing that is not an object", { agents: {}, routing: ["attendant"] }],
  ])("%s: it does not throw, and the defaults of the platform answer", (_label, value) => {
    expect(resolveRoundProfile(value).name).toBeNull();
  });
});
