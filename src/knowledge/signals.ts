/**
 * What an execution learned from its searches of the knowledge base.
 *
 * Two readers search the organization's copy of the FAQ during an execution:
 * the automatic consult of an agent profile and the `search-faq` tool. Both
 * write here, and the handler reads it when it builds the `/complete`
 * callback:
 * - a search that found nothing becomes a gap (`CompletePayload.knowledge_gaps`
 *   in openapi/agent-harness-v1.yaml);
 * - a search that matched an item marked sensitive ends the run with a
 *   person (`handoff_reason: "sensitive_topic"`).
 *
 * A gap's `query` is what the customer said. It goes to `/complete` and
 * nowhere else: never write it to a log line or to a trace step.
 */

/** One search that found nothing. The three fields of the contract, by their names there. */
export interface KnowledgeGap {
  /** `auto`: the consult of an agent profile. `tool`: a `search-faq` call. */
  mode: "auto" | "tool";
  /** The text searched. Customer speech. */
  query: string;
  /** Best similarity score the search saw, or null when it saw none. */
  best_score: number | null;
}

/** What an execution learned from its searches. One per execution, on the agent context. */
export interface KnowledgeSignals {
  gaps: KnowledgeGap[];
  /** A search matched an item marked sensitive: the run ends with a person. */
  sensitive: boolean;
}

/** `CompletePayload.knowledge_gaps.maxItems` in openapi/agent-harness-v1.yaml. */
export const KNOWLEDGE_GAPS_MAX = 5;
/** `maxLength` of a gap's `query` in openapi/agent-harness-v1.yaml. */
export const KNOWLEDGE_GAP_QUERY_MAX = 1_000;
/** The `handoff_reason` the harness writes when a search matched a sensitive item. */
export const SENSITIVE_HANDOFF_REASON = "sensitive_topic";

export function newKnowledgeSignals(): KnowledgeSignals {
  return { gaps: [], sensitive: false };
}

/**
 * Adds a gap, its query cut to the limit. Ignored past the maximum, for an
 * empty (blank) query, and for a search already in the list: the same mode
 * with the same query, compared as it is kept (cut). A model that repeats one
 * search does not fill the list with it.
 */
export function recordGap(signals: KnowledgeSignals, gap: KnowledgeGap): void {
  if (signals.gaps.length >= KNOWLEDGE_GAPS_MAX) return;
  // A tool's query comes from the model: it may not be text at all.
  if (typeof gap.query !== "string") return;
  const query = gap.query.slice(0, KNOWLEDGE_GAP_QUERY_MAX);
  if (query.trim().length === 0) return;
  if (signals.gaps.some((known) => known.mode === gap.mode && known.query === query)) return;
  signals.gaps.push({ mode: gap.mode, query, best_score: gap.best_score });
}

/** Whether a retrieved chunk belongs to an item marked sensitive: only `metadata.sensitive === true`. */
export function isSensitiveChunk(chunk: { metadata?: Record<string, unknown> | null }): boolean {
  return chunk.metadata?.["sensitive"] === true;
}
