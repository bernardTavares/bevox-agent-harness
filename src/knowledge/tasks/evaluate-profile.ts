/**
 * The agent profile an evaluation round answers with (contract 1.5.0).
 *
 * A round classifies no message, so it has no intent to route by: it takes
 * the profile a message of no listed intent would get. This module reads it
 * out of `agent_config`, the object an execution dispatch carries. It is a
 * pure function: nothing of the process is read here.
 *
 *  - With profiles (`agents` and `routing`): the profile the `default` key
 *    of the routing names. When that key is absent, goes to a person
 *    (`human`) or names no profile, the first profile, in the order of
 *    `agents`, that has a `knowledge` block. When there is none either, as
 *    with no profiles.
 *  - With no profiles: the defaults of the platform. The instructions are
 *    `agent_config.system_prompt`, empty when absent or not a text, and the
 *    numbers of the search are the ones of the process.
 *
 * What a round takes of a profile: its instructions, its model and its
 * knowledge numbers (`top_k`, `min_score`, `max_tokens`), each falling back
 * as in an execution. What it does not take:
 *  - `mode` and `intents`: a round always consults the knowledge base, for
 *    every question. A profile in `tool` mode is evaluated as if it
 *    consulted;
 *  - `on_no_match`: a question the search finds nothing for is a handoff in
 *    a round, whatever the profile says;
 *  - `tools` and `reasoning`: the answer of a round is one model call with
 *    no tools. A profile that lists a tool this process has not registered
 *    is evaluated all the same.
 *
 * The schema of the message has checked the set of profiles before a round
 * starts (`agentConfigSchema`): every profile is well formed and the routing
 * has a `default` key that goes to a person or names a profile. So two of
 * the cases above never arrive in a request: a routing with no `default`,
 * and a `default` that names no profile. The function still answers them, as
 * written above, and reads each profile on its own: it never throws.
 */
import { toKnowledgePolicy, type KnowledgePolicy } from "../../agents/profile/resolve.js";
import {
  HUMAN_DESTINATION,
  ROUTING_DEFAULT_KEY,
  agentProfileSchema,
  type AgentConfig,
  type AgentProfile,
} from "../../agents/profile/schema.js";

export interface RoundProfile {
  /** The name of the profile, as a key of `agent_config.agents`; `null` for the defaults of the platform. */
  name: string | null;
  /** The instructions the answer is written under. May be empty. */
  systemPrompt: string;
  /**
   * The model the profile names, else the `default_model` of the
   * organization; `undefined` when neither is there: the default model of
   * the process answers.
   */
  model: string | undefined;
  /** The consult of the round: automatic, for every intent, with the numbers of the profile. */
  knowledge: KnowledgePolicy;
}

/** The policy a round consults with: the numbers given, and always the automatic consult. */
function roundPolicy(profile: Pick<AgentProfile, "knowledge">): KnowledgePolicy {
  return { ...toKnowledgePolicy(profile), mode: "auto", intents: undefined };
}

type NamedProfile = [name: string, profile: AgentProfile];

function entriesOf(value: unknown): Array<[string, unknown]> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.entries(value as Record<string, unknown>)
    : [];
}

/** The profile of the round, with its name, or nothing when the platform's defaults answer. */
function pickProfile(agentConfig: AgentConfig): NamedProfile | undefined {
  // In the order of `agents`. Each profile is read with the schema of a
  // profile, so that its defaults are the ones an execution sees.
  const profiles: NamedProfile[] = [];
  for (const [name, raw] of entriesOf(agentConfig["agents"])) {
    const parsed = agentProfileSchema.safeParse(raw);
    if (parsed.success) profiles.push([name, parsed.data]);
  }

  const destination = new Map(entriesOf(agentConfig["routing"])).get(ROUTING_DEFAULT_KEY);
  const routed =
    destination === HUMAN_DESTINATION ? undefined : profiles.find(([name]) => name === destination);
  return routed ?? profiles.find(([, profile]) => profile.knowledge !== undefined);
}

export function resolveRoundProfile(agentConfig: AgentConfig): RoundProfile {
  const defaultModel = agentConfig["default_model"];
  const organizationModel = typeof defaultModel === "string" ? defaultModel : undefined;

  const picked = pickProfile(agentConfig);
  if (picked) {
    const [name, profile] = picked;
    return {
      name,
      systemPrompt: profile.system_prompt,
      model: profile.model ?? organizationModel,
      knowledge: roundPolicy(profile),
    };
  }

  const systemPrompt = agentConfig["system_prompt"];
  return {
    name: null,
    systemPrompt: typeof systemPrompt === "string" ? systemPrompt : "",
    model: organizationModel,
    knowledge: roundPolicy({}),
  };
}
