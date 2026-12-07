import { describe, expect, it } from "vitest";

import { MAX_AGENT_PROFILES, readAgentProfiles } from "../../../../src/agents/profile/schema.js";

const ATTENDANT = {
  system_prompt: "You are the assistant.",
  tools: ["search-faq", "request-human"],
};

function config(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    default_model: "openai/gpt-4o-mini",
    system_prompt: "organization prompt",
    agents: { attendant: ATTENDANT },
    routing: { default: "attendant", complaint: "human" },
    ...over,
  };
}

function messages(over: Record<string, unknown>): string[] {
  return readAgentProfiles(config(over)).issues.map(
    (issue) => `${issue.path.join(".")}: ${issue.message}`,
  );
}

describe("readAgentProfiles", () => {
  it("reads nothing, with no issues, when the organization sent no profiles", () => {
    expect(readAgentProfiles({ system_prompt: "organization prompt" })).toEqual({
      config: undefined,
      issues: [],
    });
    expect(readAgentProfiles(undefined)).toEqual({ config: undefined, issues: [] });
  });

  it("reads a valid set", () => {
    const { config: read, issues } = readAgentProfiles(config());
    expect(issues).toEqual([]);
    expect(read?.routing).toEqual({ default: "attendant", complaint: "human" });
    expect(read?.agents["attendant"]).toEqual(ATTENDANT);
  });

  it("fills the default engine and the default consult mode only inside a block that was sent", () => {
    const { config: read } = readAgentProfiles(
      config({ agents: { attendant: { ...ATTENDANT, reasoning: {}, knowledge: {} } } }),
    );
    expect(read?.agents["attendant"]?.reasoning).toEqual({ default: "react" });
    expect(read?.agents["attendant"]?.knowledge).toEqual({ mode: "tool" });
  });

  it("requires agents and routing together", () => {
    expect(messages({ routing: undefined })).toEqual(["routing: agents was sent without routing"]);
    expect(messages({ agents: undefined })).toEqual(["agents: routing was sent without agents"]);
  });

  it("rejects a profile name that is not lowercase kebab-case", () => {
    const issues = messages({ agents: { Attendant: ATTENDANT }, routing: { default: "human" } });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("agents.Attendant: profile name must match");
  });

  it("rejects the reserved names human and request-human", () => {
    for (const name of ["human", "request-human"]) {
      const issues = messages({ agents: { [name]: ATTENDANT }, routing: { default: "human" } });
      expect(issues[0]).toContain(`agents.${name}: profile name must match`);
    }
  });

  it(`allows 1 to ${MAX_AGENT_PROFILES} profiles`, () => {
    expect(MAX_AGENT_PROFILES).toBe(8);
    expect(messages({ agents: {}, routing: { default: "human" } })).toEqual([
      "agents: agents must have 1 to 8 profiles",
    ]);
    const nine = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`profile-${i}`, ATTENDANT]),
    );
    expect(messages({ agents: nine, routing: { default: "human" } })).toEqual([
      "agents: agents must have 1 to 8 profiles",
    ]);
  });

  it("requires routing.default", () => {
    expect(messages({ routing: { complaint: "human" } })).toEqual([
      "routing.default: routing.default is required",
    ]);
  });

  it("rejects a routing key that is not an intent", () => {
    expect(messages({ routing: { default: "attendant", pricing: "attendant" } })).toEqual([
      'routing.pricing: "pricing" is not an intent',
    ]);
  });

  it("rejects a destination that is neither a profile nor human", () => {
    expect(messages({ routing: { default: "seller" } })).toEqual([
      'routing.default: destination must be "human" or the name of a profile in agents',
    ]);
    expect(messages({ routing: { default: 3 } })).toEqual([
      'routing.default: destination must be "human" or the name of a profile in agents',
    ]);
  });

  it("rejects unknown keys in a profile and in its blocks", () => {
    expect(messages({ agents: { attendant: { ...ATTENDANT, persona: "x" } } })).toHaveLength(1);
    expect(
      messages({ agents: { attendant: { ...ATTENDANT, knowledge: { mode: "auto", k: 3 } } } }),
    ).toHaveLength(1);
  });

  it("rejects a repeated tool, an invalid model and an unknown intent in knowledge.intents", () => {
    expect(
      messages({ agents: { attendant: { ...ATTENDANT, tools: ["search-faq", "search-faq"] } } }),
    ).toEqual(["agents.attendant.tools: tools must not repeat a name"]);
    expect(messages({ agents: { attendant: { ...ATTENDANT, model: "not a model" } } })).toEqual([
      "agents.attendant.model: model must match charset/length/allowlist policy",
    ]);
    expect(
      messages({
        agents: { attendant: { ...ATTENDANT, knowledge: { mode: "auto", intents: ["pricing"] } } },
      }),
    ).toHaveLength(1);
  });

  it("returns no config when there is any issue", () => {
    expect(readAgentProfiles(config({ routing: { default: "seller" } })).config).toBeUndefined();
  });
});
