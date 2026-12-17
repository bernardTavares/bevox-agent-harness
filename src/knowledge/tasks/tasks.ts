/**
 * The knowledge tasks that call a model, as the workers of the knowledge
 * queues run them: one function per request kind, over one gateway and one
 * search copy made for the process. Three are short (contract 1.4.0); the
 * two of contract 1.5.0 are long, many calls in one request:
 * `ai.generate_questions` and `ai.evaluate`. The evaluation round does not
 * call the model of the tasks: the agent of the organization answers with
 * its own model, and the judge has another, so it asks for its gateways.
 * The report of the auditor (contract 1.6.0, `ai.audit`) is long too: one
 * call of the model of the tasks for each group of similar items. The
 * conversation with the auditor (`ai.audit_chat`) is short: one call for one
 * message, over the gateway, the retriever and the reader of the short
 * tasks.
 */
import type {
  AiAuditChatPayload,
  AiAuditPayload,
  AiAuditResult,
  AiEvaluatePayload,
  AiEvaluateResult,
  AiGenerateQuestionsPayload,
  AiGenerateQuestionsResult,
  AiSuggestAnswerPayload,
  AiSuggestAnswerResult,
  AiTriagePayload,
  AiTriageResult,
  AiValidatePayload,
  AiValidateResult,
} from "../messages.js";

import { answerAuditChat, type AuditChatOutcome } from "./audit-chat.js";
import { auditKnowledgeBase, type AuditDeps } from "./audit.js";
import { createEvaluator, type EvaluateDeps } from "./evaluate.js";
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
  /** `ai.evaluate`. */
  evaluate(
    organizationId: string,
    payload: AiEvaluatePayload,
  ): Promise<KnowledgeTaskOutcome<AiEvaluateResult>>;
  /** `ai.audit`. */
  audit(
    organizationId: string,
    payload: AiAuditPayload,
  ): Promise<KnowledgeTaskOutcome<AiAuditResult>>;
  /** `ai.audit_chat`. Its outcome also says how many items the model was shown. */
  auditChat(organizationId: string, payload: AiAuditChatPayload): Promise<AuditChatOutcome>;
}

/**
 * What the tasks are made over: the model, the search copy, the minimum
 * score of a match in the search of the platform, and what an evaluation
 * round and an audit report need besides.
 */
export type KnowledgeTasksDeps = KnowledgeTaskDeps &
  GenerateQuestionsDeps & {
    /** What `ai.evaluate` is made over: its own search, and the gateways it asks for. */
    evaluation: EvaluateDeps;
    /**
     * What `ai.audit` is made over, besides the gateway and the reader of
     * the tasks: the embedder, the vector search and the chunker of the
     * index, and its three numbers.
     */
    audit: Omit<AuditDeps, "gateway" | "store">;
  };

export function createKnowledgeTasks(deps: KnowledgeTasksDeps): KnowledgeTasks {
  // Made once: the gateways of the rounds are kept from one round to the next.
  const evaluate = createEvaluator(deps.evaluation);
  return {
    suggestAnswer: (organizationId, payload) => suggestAnswer(deps, organizationId, payload),
    validate: (organizationId, payload) => validateItem(deps, organizationId, payload),
    triage: (organizationId, payload) => triageSearch(deps, organizationId, payload),
    generateQuestions: (organizationId, payload) =>
      generateQuestions(deps, organizationId, payload),
    evaluate,
    audit: (organizationId, payload) =>
      auditKnowledgeBase(
        { ...deps.audit, gateway: deps.gateway, store: deps.store },
        organizationId,
        payload,
      ),
    auditChat: (organizationId, payload) => answerAuditChat(deps, organizationId, payload),
  };
}
