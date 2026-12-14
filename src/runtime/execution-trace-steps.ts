/**
 * Trace steps of an execution, built from what the handler knows.
 *
 * Pure functions: each one turns facts of the handler (a model call, the
 * analyzer's labels, a tool call...) into a `TraceStep` for the recorder
 * (`src/observability/trace-recorder.ts`), which numbers, masks, caps and
 * sends it.
 *
 * What a step may carry is the point of this module. The customer's message,
 * the prompt and the answer to the customer never enter a step:
 * - `content` is written here, with labels and numbers only;
 * - a model call carries no input and no output;
 * - an observation never uses the engine's summary, tool output, thinking or
 *   prompt (in some engines the summary is the tool output or the answer);
 * - a messaging tool (and a tool that was not found) has every string of its
 *   parameters and result replaced by a length marker, since its parameters
 *   are the text for the customer or for the staff.
 * Other tools' parameters and results pass as they are: the recorder masks
 * sensitive field names and caps the size.
 */

import { normalizeIntent } from "../agents/intents.js";
import type { KnowledgeConsult } from "../agents/profile/knowledge-consult.js";
import { classifyLLMError } from "../observability/error-classifier.js";
import { CIRCULAR, MAX_DEPTH, TOO_DEEP, cutText } from "../observability/trace-content.js";
import type { TraceStep } from "../observability/trace-recorder.js";
import type { TraceCallback } from "../reasoning/engine.js";
import type { ToolCategory } from "../tools/types.js";

import { ExecutionAbortError } from "./errors.js";

/** Sentiments the analyzer is asked for; anything else is written as OTHER_LABEL. */
const SENTIMENTS: ReadonlySet<string> = new Set([
  "positive",
  "neutral",
  "negative",
  "frustrated",
  "angry",
  "confused",
]);
/** Urgencies the analyzer is asked for; anything else is written as OTHER_LABEL. */
const URGENCIES: ReadonlySet<string> = new Set(["low", "medium", "high", "critical"]);
const OTHER_LABEL = "other";

/** Longest tool name written in an observation's content (the recorder caps `name` alike). */
const MAX_TOOL_NAME_LENGTH = 120;
/** Values `maskText` walks before the rest become TOO_DEEP. */
const MASK_NODE_BUDGET = 2_000;
/** An error class name: an identifier. Anything else is written as "Error". */
const ERROR_NAME = /^[A-Za-z_$][\w$]{0,79}$/;

// ---------------------------------------------------------------------------
// llm
// ---------------------------------------------------------------------------

export interface LlmCallFacts {
  /** The role the call declared (`classify`, `reason`...), when it declared one. */
  purpose?: string;
  /** Model that answered (after any failover). */
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** The estimated cost of the call in millionths of a dollar. */
  costUsdMicros: number;
  latencyMs: number;
}

/** One model call: role, model, tokens, cost and latency. No input, no output. */
export function llmStep(facts: LlmCallFacts): TraceStep {
  const role = facts.purpose ?? "unspecified";
  return {
    type: "llm",
    name: role,
    content: `role: ${role}; model: ${facts.model}`,
    model: facts.model,
    usage: { promptTokens: facts.promptTokens, completionTokens: facts.completionTokens },
    costUsdMicros: facts.costUsdMicros,
    durationMs: facts.latencyMs,
  };
}

// ---------------------------------------------------------------------------
// classification
// ---------------------------------------------------------------------------

export interface ClassificationFacts {
  intent: string;
  sentiment: string;
  urgency: string;
  durationMs: number;
}

/**
 * The analyzer's reading, as closed labels. Topics and any other text the
 * model wrote are left out; a value outside a vocabulary is written as
 * `unknown` (intent) or `other`.
 */
export function classificationStep(facts: ClassificationFacts): TraceStep {
  const intent = normalizeIntent(facts.intent);
  const sentiment = SENTIMENTS.has(facts.sentiment) ? facts.sentiment : OTHER_LABEL;
  const urgency = URGENCIES.has(facts.urgency) ? facts.urgency : OTHER_LABEL;
  return {
    type: "classification",
    name: "analyzer",
    content: `intent: ${intent}; sentiment: ${sentiment}; urgency: ${urgency}`,
    durationMs: facts.durationMs,
  };
}

// ---------------------------------------------------------------------------
// retrieval
// ---------------------------------------------------------------------------

/**
 * The knowledge consult: status, count and, per source, ids and score. No
 * excerpt text, and never the text searched (it is customer speech).
 *
 * `found` lists the excerpts that went into the prompt. `sensitive` lists the
 * matches that belong to an item marked sensitive: none of them was used, so
 * the count of excerpts is zero.
 */
export function retrievalStep(consult: KnowledgeConsult, durationMs: number): TraceStep {
  const sources =
    consult.status === "found" || consult.status === "sensitive"
      ? consult.excerpts.map((e) => ({
          document_id: e.documentId,
          chunk_id: e.chunkId,
          score: e.score,
        }))
      : [];
  const used = consult.status === "found" ? sources.length : 0;
  const content =
    consult.status === "sensitive"
      ? `status: sensitive; excerpts used: 0; sensitive sources: ${sources.length}`
      : `status: ${consult.status}; excerpts used: ${used}`;
  return {
    type: "retrieval",
    name: "knowledge",
    content,
    durationMs,
    output: { status: consult.status, excerpts: used, sources },
  };
}

// ---------------------------------------------------------------------------
// tool_call
// ---------------------------------------------------------------------------

/**
 * Why an executor did not run a tool. `sensitive handoff`: a search of the
 * execution matched an item marked sensitive, so no tool runs any more.
 */
export type ToolRefusal = "tool not found" | "permission denied" | "sensitive handoff";

export interface ToolCallFacts {
  toolName: string;
  /** Category of the registered tool; undefined when no tool has that name. */
  category: ToolCategory | undefined;
  /** Set when the executor did not run the tool. */
  refused?: ToolRefusal;
  durationMs: number;
  /** Parameters the tool was (or would have been) called with. */
  params: unknown;
  /** What the executor returned: normally a ToolResult. */
  result?: unknown;
  /** True when the tool threw; `error` is what it threw. */
  threw?: boolean;
  error?: unknown;
}

/**
 * One tool call. A messaging tool, or a name no tool has, keeps no text:
 * every string of its parameters and output becomes a length marker.
 */
export function toolCallStep(facts: ToolCallFacts): TraceStep {
  let content: string;
  let output: unknown;
  if (facts.threw) {
    content = "failed";
    output = { error: errorLabel(facts.error) };
  } else {
    content = facts.refused ?? (toolSucceeded(facts.result) ? "ok" : "failed");
    output = toolOutput(facts.result);
  }
  const strict = facts.category === undefined || facts.category === "messaging";
  return {
    type: "tool_call",
    name: facts.toolName,
    content,
    durationMs: facts.durationMs,
    input: strict ? maskText(facts.params) : facts.params,
    output: strict ? maskText(output) : output,
    isError: content !== "ok",
  };
}

function isToolResult(
  value: unknown,
): value is { success: boolean; data?: unknown; error?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { success?: unknown }).success === "boolean"
  );
}

function toolSucceeded(result: unknown): boolean {
  return isToolResult(result) ? result.success : true;
}

/** The result data, or the error; anything that is not a ToolResult as it is. */
function toolOutput(result: unknown): unknown {
  if (!isToolResult(result)) return result;
  return result.success ? result.data : { error: result.error };
}

/**
 * A copy of `value` where every string is replaced by `[text: N chars]`, at
 * any depth. Numbers, booleans and null stay; field names stay. Deeper than
 * MAX_DEPTH (or past a node budget) a value becomes TOO_DEEP, and a cycle
 * becomes CIRCULAR. The input is not mutated.
 */
export function maskText(value: unknown): unknown {
  return maskWalk(value, 0, { ancestors: new Set(), nodes: 0 });
}

function maskWalk(
  value: unknown,
  depth: number,
  state: { ancestors: Set<object>; nodes: number },
): unknown {
  state.nodes += 1;
  if (state.nodes > MASK_NODE_BUDGET || depth > MAX_DEPTH) return TOO_DEEP;
  if (typeof value === "string") return `[text: ${value.length} chars]`;
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (state.ancestors.has(value)) return CIRCULAR;
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => maskWalk(item, depth + 1, state));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const masked = maskWalk((value as Record<string, unknown>)[key], depth + 1, state);
      // `__proto__` must stay an own field, not change the copy's prototype.
      Object.defineProperty(out, key, {
        value: masked,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    state.ancestors.delete(value);
  }
}

// ---------------------------------------------------------------------------
// observation
// ---------------------------------------------------------------------------

/**
 * One engine step, as labels: index, success or failure, the tool it called,
 * the stop signal. Never the summary, the tool output, the thinking or the
 * prompt the event also carries.
 */
export function observationStep(event: Parameters<TraceCallback>[0]): TraceStep {
  const parts = [`step ${event.stepIndex}`, event.stepResult.success ? "ok" : "failed"];
  const toolName = event.stepResult.toolName;
  if (typeof toolName === "string" && toolName.length > 0) {
    parts.push(`tool: ${cutText(toolName, MAX_TOOL_NAME_LENGTH)}`);
  }
  if (event.observation.stopSignal === true) parts.push("stop");
  return { type: "observation", name: event.engineStrategy, content: parts.join("; ") };
}

// ---------------------------------------------------------------------------
// outcome
// ---------------------------------------------------------------------------

export interface OutcomeFacts {
  /** The strategy sent in /complete. */
  strategy: string;
  /** A closed label that qualifies it (a handoff reason, a workflow status). */
  detail?: string;
  isError?: boolean;
}

/** How the execution ended, named by the strategy sent in /complete. */
export function outcomeStep(facts: OutcomeFacts): TraceStep {
  const step: TraceStep = {
    type: "outcome",
    name: facts.strategy,
    content: facts.detail ? `${facts.strategy}: ${facts.detail}` : facts.strategy,
  };
  if (facts.isError !== undefined) step.isError = facts.isError;
  return step;
}

/**
 * A label for what was thrown, never its message: the abort reason, else the
 * error's class name, plus the LLM error category when one is recognized.
 */
export function errorLabel(err: unknown): string {
  if (err instanceof ExecutionAbortError) return err.reason;
  if (!(err instanceof Error)) return "non-error value";
  const name = typeof err.name === "string" && ERROR_NAME.test(err.name) ? err.name : "Error";
  const category = classifyLLMError(err);
  return category === "unknown" ? name : `${name} (${category})`;
}

/** The failure sent by the error boundary in /complete. */
export function errorOutcomeStep(strategy: string, err: unknown): TraceStep {
  return outcomeStep({ strategy, detail: errorLabel(err), isError: true });
}

/** An error that left the handler with no /complete sent for it. */
export function unreportedErrorStep(err: unknown): TraceStep {
  return {
    type: "outcome",
    name: "error",
    content: `error: ${errorLabel(err)}; no /complete sent`,
    isError: true,
  };
}
