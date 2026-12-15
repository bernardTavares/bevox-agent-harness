import type { AgentDefinition } from "../types.js";

import {
  HUMAN_DESTINATION,
  ROUTING_DEFAULT_KEY,
  readAgentProfiles,
  type AgentProfile,
} from "./schema.js";

/**
 * A profile the harness cannot run as it was configured. Terminal: the run
 * ends as failed, with nothing for the customer, and is not retried.
 */
export class AgentProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentProfileError";
  }
}

/** When and how the knowledge base is consulted before the first step. */
export interface KnowledgePolicy {
  mode: "tool" | "auto";
  /** Intents that trigger the automatic consult. undefined means every intent. */
  intents: readonly string[] | undefined;
  topK: number | undefined;
  minScore: number | undefined;
  maxTokens: number;
  onNoMatch: "answer" | "handoff";
}

export const DEFAULT_KNOWLEDGE_MAX_TOKENS = 1_000;
const DEFAULT_STEP_THRESHOLD = 5;
const DEFAULT_PARALLEL_THRESHOLD = 2;

export type AgentResolution =
  /** The organization sent no profiles: the global router and the built-in agent decide. */
  | { kind: "legacy" }
  /** The conversation goes to a person. */
  | { kind: "human" }
  | {
      kind: "profile";
      name: string;
      definition: AgentDefinition;
      systemPrompt: string;
      model: string | undefined;
      /** Every registered tool the profile does not list. */
      deniedTools: string[];
      knowledge: KnowledgePolicy;
    };

export interface ResolveInput {
  agentConfig: Record<string, unknown> | undefined;
  intent: string;
  /** Names of every tool registered in this process. */
  knownToolNames: readonly string[];
}

function toDefinition(name: string, profile: AgentProfile): AgentDefinition {
  const escalation = profile.reasoning?.escalation;
  const escalateTo = escalation?.escalate_to;
  const retries = (escalation?.on_failure ?? "reflexion") === "reflexion";
  return {
    name,
    type: "surface",
    description: `Agent profile "${name}" from the organization's configuration`,
    reasoning: {
      default: profile.reasoning?.default ?? "react",
      // Without a target engine the thresholds are never reached, so the
      // step evaluator never asks for a switch.
      escalation: {
        stepThreshold: escalateTo
          ? (escalation?.step_threshold ?? DEFAULT_STEP_THRESHOLD)
          : Number.POSITIVE_INFINITY,
        parallelThreshold: escalateTo
          ? (escalation?.parallel_threshold ?? DEFAULT_PARALLEL_THRESHOLD)
          : Number.POSITIVE_INFINITY,
        ...(escalateTo ? { escalateTo } : {}),
        ...(retries ? { onFailure: "reflexion" as const } : {}),
      },
    },
    permissions: { required: [], optional: [...profile.tools], denied: [] },
  };
}

/**
 * The knowledge numbers of a profile, each with its fallback: no `top_k` and
 * no `min_score` mean the defaults of the process, which the consult fills
 * in. A profile with no `knowledge` block gets the policy of the platform.
 * Also read by the evaluation round of the knowledge queues, so that a round
 * searches with the numbers an execution would.
 */
export function toKnowledgePolicy(profile: Pick<AgentProfile, "knowledge">): KnowledgePolicy {
  const knowledge = profile.knowledge;
  return {
    mode: knowledge?.mode ?? "tool",
    intents: knowledge?.intents,
    topK: knowledge?.top_k,
    minScore: knowledge?.min_score,
    maxTokens: knowledge?.max_tokens ?? DEFAULT_KNOWLEDGE_MAX_TOKENS,
    onNoMatch: knowledge?.on_no_match ?? "answer",
  };
}

/**
 * Decides who answers this run: the built-in path, a person, or one of the
 * organization's profiles, turned into the agent definition the engines use.
 */
export function resolveExecutionAgent(input: ResolveInput): AgentResolution {
  const { config, issues } = readAgentProfiles(input.agentConfig);
  if (issues.length > 0) {
    const detail = issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new AgentProfileError(`Invalid agent profiles: ${detail}`);
  }
  if (!config) return { kind: "legacy" };

  const destination = config.routing[input.intent] ?? config.routing[ROUTING_DEFAULT_KEY];
  const profile = destination === undefined ? undefined : config.agents[destination];
  if (destination === undefined || destination === HUMAN_DESTINATION || !profile) {
    return { kind: "human" };
  }

  const unknown = profile.tools.filter((tool) => !input.knownToolNames.includes(tool));
  if (unknown.length > 0) {
    throw new AgentProfileError(
      `Agent profile "${destination}" lists tools that are not registered: ${unknown.join(", ")}`,
    );
  }

  return {
    kind: "profile",
    name: destination,
    definition: toDefinition(destination, profile),
    systemPrompt: profile.system_prompt,
    model: profile.model,
    deniedTools: input.knownToolNames.filter((tool) => !profile.tools.includes(tool)),
    knowledge: toKnowledgePolicy(profile),
  };
}
