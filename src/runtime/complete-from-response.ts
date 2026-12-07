import type { BuildCompleteOptions } from "../integration/bevox-callback.js";
import type { AgentResponse } from "../reasoning/engine.js";

import { NoUsableAnswerError } from "./errors.js";

export interface CompleteFromResponse {
  /** Options for `buildCompletePayload`. */
  options: BuildCompleteOptions;
  /** Discriminator of the /complete idempotency key (`completeKey` kind). */
  keyKind: "success" | "request-human";
}

/**
 * Translates what the engine reported (answer | handoff | none) into the
 * terminal /complete callback.
 *
 * - answer  → the engine's strategy, the text and any proposals captured.
 * - handoff → `request-human` with the agent's reason and an empty text.
 *             Proposals are dropped: the agent asked for a person instead.
 * - none    → throws NoUsableAnswerError; the handler's error boundary emits
 *             the single terminal /complete(failed).
 *
 * A response without `outcome` comes from an engine that predates the field
 * (direct, workflow) and is an answer.
 */
export function completeFromResponse(
  agentResponse: AgentResponse,
  base: {
    sentiment: string;
    usage?: { prompt_tokens: number; completion_tokens: number };
    proposals: unknown[];
  },
): CompleteFromResponse {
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
    },
  };
}
