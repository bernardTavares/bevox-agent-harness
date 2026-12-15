import { z } from "zod";

import { isValidModelString } from "../../integration/llm/model-id.js";
import { INTENTS } from "../intents.js";

/** Routing destination that is not a profile: the conversation goes to a person. */
export const HUMAN_DESTINATION = "human";
/** Routing key that applies to every intent the table does not list. */
export const ROUTING_DEFAULT_KEY = "default";
export const MAX_AGENT_PROFILES = 8;

const PROFILE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** Names the runtime already gives a meaning to. */
const RESERVED_NAMES: ReadonlySet<string> = new Set([HUMAN_DESTINATION, "request-human"]);

const reasoningSchema = z
  .object({
    default: z.enum(["react", "direct", "plan-execute", "rewoo"]).default("react"),
    escalation: z
      .object({
        escalate_to: z.enum(["plan-execute", "rewoo"]).optional(),
        step_threshold: z.number().int().min(1).optional(),
        parallel_threshold: z.number().int().min(2).optional(),
        on_failure: z.enum(["reflexion", "abort"]).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const knowledgeSchema = z
  .object({
    mode: z.enum(["tool", "auto"]).default("tool"),
    intents: z.array(z.enum(INTENTS)).min(1).optional(),
    top_k: z.number().int().min(1).max(20).optional(),
    min_score: z.number().min(0).max(1).optional(),
    max_tokens: z.number().int().min(100).max(4000).optional(),
    on_no_match: z.enum(["answer", "handoff"]).optional(),
  })
  .strict();

export const agentProfileSchema = z
  .object({
    system_prompt: z.string().min(1).max(20_000),
    model: z
      .string()
      .refine(isValidModelString, "model must match charset/length/allowlist policy")
      .optional(),
    reasoning: reasoningSchema.optional(),
    tools: z
      .array(z.string().min(1).max(64))
      .max(50)
      .refine((names) => new Set(names).size === names.length, "tools must not repeat a name"),
    knowledge: knowledgeSchema.optional(),
  })
  .strict();

/** One surface agent described by the organization's data. */
export type AgentProfile = z.infer<typeof agentProfileSchema>;

export interface AgentProfilesConfig {
  agents: Record<string, AgentProfile>;
  /** An intent, or "default", to the name of a profile or to "human". */
  routing: Record<string, string>;
}

export interface ProfileIssue {
  path: (string | number)[];
  message: string;
}

export interface AgentProfilesReading {
  /** undefined when the organization sent no profiles, and when the set is invalid. */
  config: AgentProfilesConfig | undefined;
  issues: ProfileIssue[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads `agents` and `routing` out of `agent_config`.
 *
 * The two travel together. An organization that sends neither has no
 * profiles, which is not an issue: the run takes the built-in path.
 */
export function readAgentProfiles(
  agentConfig: Record<string, unknown> | undefined,
): AgentProfilesReading {
  const rawAgents = agentConfig?.["agents"];
  const rawRouting = agentConfig?.["routing"];
  if (rawAgents === undefined && rawRouting === undefined) {
    return { config: undefined, issues: [] };
  }

  const issues: ProfileIssue[] = [];
  if (rawAgents === undefined) {
    issues.push({ path: ["agents"], message: "routing was sent without agents" });
  } else if (!isPlainObject(rawAgents)) {
    issues.push({ path: ["agents"], message: "agents must be an object keyed by profile name" });
  }
  if (rawRouting === undefined) {
    issues.push({ path: ["routing"], message: "agents was sent without routing" });
  } else if (!isPlainObject(rawRouting)) {
    issues.push({ path: ["routing"], message: "routing must be an object" });
  }
  if (!isPlainObject(rawAgents) || !isPlainObject(rawRouting)) {
    return { config: undefined, issues };
  }

  const names = Object.keys(rawAgents);
  if (names.length === 0 || names.length > MAX_AGENT_PROFILES) {
    issues.push({
      path: ["agents"],
      message: `agents must have 1 to ${MAX_AGENT_PROFILES} profiles`,
    });
  }

  const agents: Record<string, AgentProfile> = {};
  for (const name of names) {
    if (RESERVED_NAMES.has(name) || !PROFILE_NAME.test(name)) {
      issues.push({
        path: ["agents", name],
        message: `profile name must match ${PROFILE_NAME.source} and must not be "human" or "request-human"`,
      });
      continue;
    }
    const parsed = agentProfileSchema.safeParse(rawAgents[name]);
    if (parsed.success) {
      agents[name] = parsed.data;
      continue;
    }
    for (const issue of parsed.error.issues) {
      issues.push({
        path: ["agents", name, ...issue.path.map((p) => (typeof p === "number" ? p : String(p)))],
        message: issue.message,
      });
    }
  }

  const routing: Record<string, string> = {};
  if (rawRouting[ROUTING_DEFAULT_KEY] === undefined) {
    issues.push({ path: ["routing", ROUTING_DEFAULT_KEY], message: "routing.default is required" });
  }
  for (const [key, destination] of Object.entries(rawRouting)) {
    if (key !== ROUTING_DEFAULT_KEY && !(INTENTS as readonly string[]).includes(key)) {
      issues.push({ path: ["routing", key], message: `"${key}" is not an intent` });
      continue;
    }
    if (
      typeof destination !== "string" ||
      (destination !== HUMAN_DESTINATION && !names.includes(destination))
    ) {
      issues.push({
        path: ["routing", key],
        message: 'destination must be "human" or the name of a profile in agents',
      });
      continue;
    }
    routing[key] = destination;
  }

  return issues.length > 0
    ? { config: undefined, issues }
    : { config: { agents, routing }, issues: [] };
}

/**
 * `agent_config` as a message carries it: an open object. Two things in it
 * are checked. `default_model`, when sent, follows the policy of a model id.
 * `agents` and `routing` (contract 1.1.0), when sent, are a set the contract
 * accepts: a set it rejects makes the whole message invalid, so no profile
 * is run on a guess. Every other key is kept as sent.
 *
 * One definition for every message that carries an `agent_config`: the
 * execution dispatch, where the key is optional, and the `ai.evaluate`
 * request of the knowledge queues (contract 1.5.0), where it is required.
 * What depends on the process that runs the profile (a tool it has not
 * registered) is found when the profile is resolved, not here.
 */
export const agentConfigSchema = z
  .record(z.string(), z.unknown())
  .refine((cfg) => {
    const model = cfg["default_model"];
    if (model === undefined) return true;
    return typeof model === "string" && isValidModelString(model);
  }, "default_model must match charset/length/allowlist policy")
  .superRefine((cfg, ctx) => {
    for (const issue of readAgentProfiles(cfg).issues) {
      ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
    }
  });

/** `agent_config` of a dispatch or of an evaluation round, as it was sent. */
export type AgentConfig = z.infer<typeof agentConfigSchema>;
