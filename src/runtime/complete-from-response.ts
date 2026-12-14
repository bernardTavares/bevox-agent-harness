import type { BuildCompleteOptions } from "../integration/bevox-callback.js";
import { SENSITIVE_HANDOFF_REASON, type KnowledgeSignals } from "../knowledge/signals.js";
import type { AgentResponse } from "../reasoning/engine.js";

import { NoUsableAnswerError } from "./errors.js";

export interface CompleteFromResponse {
  /** Options for `buildCompletePayload`. */
  options: BuildCompleteOptions;
  /** Discriminator of the /complete idempotency key (`completeKey` kind). */
  keyKind: "success" | "request-human";
  /**
   * Set when the harness, not the agent, ended the run with a person. It is
   * a fixed label, never text the agent wrote, so the caller may write it to
   * the audit and to the trace.
   */
  harnessHandoff?: typeof SENSITIVE_HANDOFF_REASON;
}

/**
 * Translates what the engine reported (answer | handoff | none) into the
 * terminal /complete callback.
 *
 * - a search matched an item marked sensitive (`knowledgeSignals.sensitive`)
 *           → `request-human` with the reason `sensitive_topic`, an empty
 *             text and no proposals, whatever the engine reported: an
 *             answer is dropped, the agent's own handoff reason is replaced
 *             and a run with nothing usable does not throw.
 * - answer  → the engine's strategy, the text and any proposals captured.
 * - handoff → `request-human` with the agent's reason and an empty text.
 *             Proposals are dropped: the agent asked for a person instead.
 * - none    → throws NoUsableAnswerError; the handler's error boundary emits
 *             the single terminal /complete(failed).
 *
 * A response without `outcome` comes from an engine that predates the field
 * (direct, workflow) and is an answer.
 *
 * The searches that found nothing (`knowledgeSignals.gaps`) go with every
 * outcome returned here. A failure never carries them: it is not built here.
 */
export function completeFromResponse(
  agentResponse: AgentResponse,
  base: {
    sentiment: string;
    usage?: { prompt_tokens: number; completion_tokens: number };
    proposals: unknown[];
    /** What the execution learned from its searches of the knowledge base. */
    knowledgeSignals?: KnowledgeSignals;
  },
): CompleteFromResponse {
  const signals = base.knowledgeSignals;
  const gaps = signals && signals.gaps.length > 0 ? { knowledgeGaps: signals.gaps } : {};

  if (signals?.sensitive) {
    return {
      keyKind: "request-human",
      harnessHandoff: SENSITIVE_HANDOFF_REASON,
      options: {
        responseText: "",
        sentiment: base.sentiment,
        strategy: "request-human",
        ...(base.usage ? { usage: base.usage } : {}),
        handoffReason: SENSITIVE_HANDOFF_REASON,
        ...gaps,
      },
    };
  }

  const outcome = agentResponse.outcome ?? "answer";

  if (outcome === "none") {
    throw new NoUsableAnswerError(agentResponse.strategy);
  }

  if (outcome === "handoff") {
    return {
      keyKind: "request-human",
      options: {
        responseText: "",
        sentiment: base.sentiment,
        strategy: "request-human",
        ...(base.usage ? { usage: base.usage } : {}),
        handoffReason: agentResponse.handoffReason ?? "",
        ...gaps,
      },
    };
  }

  return {
    keyKind: "success",
    options: {
      responseText: agentResponse.answer,
      sentiment: base.sentiment,
      strategy: agentResponse.strategy,
      ...(base.usage ? { usage: base.usage } : {}),
      proposals: base.proposals,
      ...gaps,
    },
  };
}
