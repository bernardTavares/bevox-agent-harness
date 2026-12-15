/**
 * The knowledge tasks that call a model, as the workers of the knowledge
 * queues run them: one function per request kind, over one gateway and one
 * search copy made for the process. Three are short (contract 1.4.0);
 * `ai.generate_questions` (contract 1.5.0) is long, many calls in one
 * request.
 */
import type {
  AiGenerateQuestionsPayload,
  AiGenerateQuestionsResult,
  AiSuggestAnswerPayload,
  AiSuggestAnswerResult,
  AiTriagePayload,
  AiTriageResult,
  AiValidatePayload,
  AiValidateResult,
} from "../messages.js";

import { generateQuestions, type GenerateQuestionsDeps } from "./generate.js";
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
  /** `ai.generate_questions`. */
  generateQuestions(
    organizationId: string,
    payload: AiGenerateQuestionsPayload,
  ): Promise<KnowledgeTaskOutcome<AiGenerateQuestionsResult>>;
}

/**
 * What the tasks are made over: the model, the search copy, and the minimum
 * score of a match in the search of the platform.
 */
export type KnowledgeTasksDeps = KnowledgeTaskDeps & GenerateQuestionsDeps;

export function createKnowledgeTasks(deps: KnowledgeTasksDeps): KnowledgeTasks {
  return {
    suggestAnswer: (organizationId, payload) => suggestAnswer(deps, organizationId, payload),
    validate: (organizationId, payload) => validateItem(deps, organizationId, payload),
    triage: (organizationId, payload) => triageSearch(deps, organizationId, payload),
    generateQuestions: (organizationId, payload) =>
      generateQuestions(deps, organizationId, payload),
  };
}
