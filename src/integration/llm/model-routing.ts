/**
 * Model routing by call role.
 *
 * LLM_MODEL_ROUTING holds a JSON object keyed by role (see llm-call.ts) plus
 * an optional "default". A role's route may name a model, a reasoning effort
 * and an output token limit. A role with no route keeps the execution's own
 * default model. "default" applies to every call and carries no model: the
 * default model is the one of the organization.
 */
import { z } from "zod";

import { getEnv } from "../../config/env.js";

import { LLM_ROLES, REASONING_EFFORTS, type LlmRole, type ReasoningEffort } from "./llm-call.js";
import { isValidModelString } from "./model-id.js";

const reasoningEffort = z.enum(REASONING_EFFORTS).optional();
const maxTokens = z.number().int().positive().max(200_000).optional();

const hasAField = (route: Record<string, unknown>): boolean =>
  Object.values(route).some((value) => value !== undefined);

const roleRouteSchema = z
  .strictObject({
    model: z
      .string()
      .refine(isValidModelString, "model does not match the model id policy")
      // The gateway reads the provider from the prefix. With no prefix it
      // falls back to the default model, so the route would be ignored.
      .refine(
        (model) => model.includes("/"),
        "model needs a provider prefix (openai/, gemini/ or anthropic/)",
      )
      .optional(),
    reasoning_effort: reasoningEffort,
    max_tokens: maxTokens,
  })
  .refine(hasAField, "a route needs at least one of: model, reasoning_effort, max_tokens");

const defaultRouteSchema = z
  .strictObject({
    reasoning_effort: reasoningEffort,
    max_tokens: maxTokens,
  })
  .refine(hasAField, "the default route needs at least one of: reasoning_effort, max_tokens");

const modelRoutingSchema = z.strictObject({
  default: defaultRouteSchema.optional(),
  classify: roleRouteSchema.optional(),
  extract: roleRouteSchema.optional(),
  reason: roleRouteSchema.optional(),
  plan: roleRouteSchema.optional(),
  execute: roleRouteSchema.optional(),
  evaluate: roleRouteSchema.optional(),
});

export type ModelRouting = z.infer<typeof modelRoutingSchema>;

/** What a call gets from the routing. Every field may be absent. */
export interface ResolvedRoute {
  /** Model id in the same form as `agent_config.default_model`. */
  model: string | undefined;
  reasoningEffort: ReasoningEffort | undefined;
  maxTokens: number | undefined;
}

/**
 * Parses the JSON of LLM_MODEL_ROUTING. Absent or blank means no routing.
 * Throws with a readable message on invalid JSON or shape; it is called at
 * boot, so a bad value stops the process instead of silently routing nothing.
 */
export function parseModelRouting(raw: string | undefined): ModelRouting {
  if (raw === undefined || raw.trim() === "") return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`LLM_MODEL_ROUTING is not valid JSON: ${(err as Error).message}`);
  }
  const result = modelRoutingSchema.safeParse(json);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`LLM_MODEL_ROUTING is invalid: ${issues}`);
  }
  return result.data;
}

/** The route of a call: the role's own settings over the default ones. */
export function resolveRoute(routing: ModelRouting, role: LlmRole | undefined): ResolvedRoute {
  const own = role ? routing[role] : undefined;
  const base = routing.default;
  return {
    model: own?.model,
    reasoningEffort: own?.reasoning_effort ?? base?.reasoning_effort,
    maxTokens: own?.max_tokens ?? base?.max_tokens,
  };
}

/** One line for the boot log. */
export function describeModelRouting(routing: ModelRouting): string {
  const parts: string[] = [];
  for (const key of ["default", ...LLM_ROLES] as const) {
    const route = routing[key];
    if (!route) continue;
    const bits = [
      "model" in route ? route.model : undefined,
      route.reasoning_effort ? `effort ${route.reasoning_effort}` : undefined,
      route.max_tokens ? `max ${route.max_tokens}` : undefined,
    ].filter((bit): bit is string => bit !== undefined);
    parts.push(`${key}: ${bits.join(", ")}`);
  }
  return parts.length > 0 ? parts.join("; ") : "off";
}

let cached: ModelRouting | undefined;

/** The routing of this process, parsed once from the environment. */
export function getModelRouting(): ModelRouting {
  cached ??= parseModelRouting(getEnv().LLM_MODEL_ROUTING);
  return cached;
}

/** Test-only: forget the parsed routing. */
export function resetModelRoutingCacheForTests(): void {
  cached = undefined;
}
