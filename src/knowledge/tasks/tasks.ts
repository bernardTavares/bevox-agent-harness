/**
 * The three knowledge tasks that call a model (contract 1.4.0), as the
 * worker of the knowledge queues runs them: one function per request kind,
 * over one gateway and one search copy made for the process.
 */
import type {
  AiSuggestAnswerPayload,
  AiSuggestAnswerResult,
  AiTriagePayload,
  AiTriageResult,
  AiValidatePayload,
  AiValidateResult,
} from "../messages.js";

import type { KnowledgeTaskDeps, KnowledgeTaskOutcome } from "./runner.js";
import { suggestAnswer } from "./suggest.js";
import { triageSearch } from "./triage.js";
import { validateItem } from "./validate.js";

/**
 * What the worker calls for an `ai.*` request. Each returns the `result` of
 * its kind, and `usage` when a model was called; each fails with a
 * `KnowledgeTaskError` that carries the code of the failure.
 */
export interface KnowledgeTasks {
  /** `ai.suggest_answer`. */
  suggestAnswer(
    organizationId: string,
    payload: AiSuggestAnswerPayload,
  ): Promise<KnowledgeTaskOutcome<AiSuggestAnswerResult>>;
  /** `ai.validate`. */
  validate(
    organizationId: string,
    payload: AiValidatePayload,
  ): Promise<KnowledgeTaskOutcome<AiValidateResult>>;
  /** `ai.triage`. */
  triage(
    organizationId: string,
    payload: AiTriagePayload,
  ): Promise<KnowledgeTaskOutcome<AiTriageResult>>;
}

export function createKnowledgeTasks(deps: KnowledgeTaskDeps): KnowledgeTasks {
  return {
    suggestAnswer: (organizationId, payload) => suggestAnswer(deps, organizationId, payload),
    validate: (organizationId, payload) => validateItem(deps, organizationId, payload),
    triage: (organizationId, payload) => triageSearch(deps, organizationId, payload),
  };
}
