import type { AgentDefinition } from "../agents/types.js";
import type { ExecutionPayload } from "../runtime/execution-handler.js";

import type { PermissionContext } from "./types.js";

export interface PermissionContextBuilderOptions {
  agent: AgentDefinition;
  payload: ExecutionPayload;
  unavailableTools: string[];
  /**
   * Optional pre-computed account-denied tools list. When omitted, builder
   * derives it from `payload` via `deriveAccountDeniedTools` (which requires
   * `allKnownToolNames` to compute the complement of `payload.skills`).
   *
   * Prefer passing `allKnownToolNames` and letting the builder derive — the
   * `accountDeniedTools` escape hatch exists only for callers that have
   * already computed the list out-of-band (e.g. tests).
   */
  accountDeniedTools?: string[];
  /**
   * Full set of tool names registered in the runtime tool registry. Required
   * for `payload.skills` (whitelist) → `accountDeniedTools` (blacklist)
   * derivation. When omitted (and `accountDeniedTools` is also omitted), a
   * payload whose `skills` lists tools throws
   * `AllowlistWithoutRegistryError`: the whitelist cannot be enforced.
   */
  allKnownToolNames?: string[];
}

/** In `payload.skills`: every registered tool. A literal value, not a glob. */
export const ALLOW_EVERY_TOOL = "*";

/**
 * The dispatch lists the tools it allows, but there is no registered tool to
 * take the complement from. Applying the denylist alone would grant more than
 * the caller asked for, so the execution fails instead.
 */
export class AllowlistWithoutRegistryError extends Error {
  constructor() {
    super("The dispatch has a tool allowlist (`skills`), but the tool registry is empty");
    this.name = "AllowlistWithoutRegistryError";
  }
}

/** The tool names the payload restricts the execution to, if it does. */
function restrictingAllowlist(payload: ExecutionPayload): string[] | undefined {
  const allow: string[] = Array.isArray(payload.skills) ? payload.skills : [];
  if (allow.length === 0 || allow.includes(ALLOW_EVERY_TOOL)) return undefined;
  return allow;
}

/** Throws when the payload has an allowlist and no tool is registered. */
export function assertAllowlistCanApply(
  payload: ExecutionPayload,
  allKnownToolNames: string[],
): void {
  if (restrictingAllowlist(payload) && allKnownToolNames.length === 0) {
    throw new AllowlistWithoutRegistryError();
  }
}

/**
 * PERM-05 (auditoria 2026-06-02): derive the Layer-2 `accountDeniedTools`
 * list from the inbound execution payload.
 *
 * Semantic model (clarified for PERM-05):
 *
 * - `payload.account_denied_tools` is an **explicit blacklist** (authoritative,
 *   used as-is). Tools listed here are always denied at Layer 2 regardless of
 *   the allowlist.
 *
 * - `payload.skills` is an **allowlist** of permitted tools. When non-empty,
 *   the complement (all registered tool names \ skills) is added to the
 *   denylist. `"*"` in the list allows every registered tool (only the
 *   explicit blacklist applies). When empty, no allowlist filter is applied
 *   either: bevox-backend sends an empty list on every dispatch, so denying
 *   every tool here needs it to send `"*"` first.
 *
 * - The final list is the **union** of:
 *   1. `payload.account_denied_tools` (explicit deny), and
 *   2. `complement(allKnownToolNames, payload.skills)` when both are non-empty.
 *
 * - Deduplicated (stable order: explicit-deny first, then complement).
 *
 * An allowlist with `allKnownToolNames` omitted or empty throws
 * `AllowlistWithoutRegistryError`: there is no complement to deny.
 */
export function deriveAccountDeniedTools(
  payload: ExecutionPayload,
  allKnownToolNames?: string[],
): string[] {
  const payloadDenied = (payload as { account_denied_tools?: unknown }).account_denied_tools;
  const explicitDeny: string[] = Array.isArray(payloadDenied)
    ? (payloadDenied as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  const allow = restrictingAllowlist(payload);
  if (!allow) {
    // No allowlist → only explicit denylist applies (deduplicated).
    return Array.from(new Set(explicitDeny));
  }
  if (!allKnownToolNames?.length) throw new AllowlistWithoutRegistryError();

  // Compute complement: all registered tools not in the allowlist.
  const allowSet = new Set(allow);
  const complement: string[] = [];
  for (const tool of allKnownToolNames) {
    if (!allowSet.has(tool)) {
      complement.push(tool);
    }
  }

  // Union: explicit deny first (stable), then complement (deduplicated).
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const t of explicitDeny) {
    if (!seen.has(t)) {
      seen.add(t);
      merged.push(t);
    }
  }
  for (const t of complement) {
    if (!seen.has(t)) {
      seen.add(t);
      merged.push(t);
    }
  }
  return merged;
}

export function buildPermissionContext(opts: PermissionContextBuilderOptions): PermissionContext {
  const organizationId = opts.payload.organization_id;
  const conversationKey =
    typeof opts.payload.conversation?.["id"] === "string"
      ? opts.payload.conversation["id"]
      : String(opts.payload.conversation?.["id"] ?? opts.payload.execution_id);
  const inboxId =
    typeof opts.payload.context?.["inbox_id"] === "number"
      ? opts.payload.context["inbox_id"]
      : undefined;

  // PERM-05: prefer caller-supplied accountDeniedTools (test escape hatch);
  // otherwise derive from payload + registry tool names. Both default to
  // an empty array, preserving legacy behaviour when neither input is given.
  const accountDeniedTools =
    opts.accountDeniedTools ?? deriveAccountDeniedTools(opts.payload, opts.allKnownToolNames);

  return {
    executionId: opts.payload.execution_id,
    agentName: opts.agent.name,
    agentType: opts.agent.type,
    organizationId,
    inboxId,
    conversationKey,
    unavailableTools: opts.unavailableTools,
    accountDeniedTools,
  };
}
