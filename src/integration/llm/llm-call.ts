/**
 * Vocabulary of an LLM call: what it is for, and how hard the model should
 * reason. Dependency-free on purpose: agents, engines, the gateway and the
 * routing configuration all share it.
 */

/**
 * What an LLM call is for. Each call site declares its role, and the model
 * routing configuration can send each role to a different model.
 *
 *   classify  message classification (MessageAnalyzer)
 *   extract   memory extraction (MemoryExtractor)
 *   reason    one think-and-act step of ReAct; the single call of Direct
 *   plan      writing or revising a plan (Plan-and-Execute, ReWOO)
 *   execute   carrying out one step of a plan
 *   evaluate  judging a step: the divergence score of Plan-and-Execute
 */
export const LLM_ROLES = ["classify", "extract", "reason", "plan", "execute", "evaluate"] as const;
export type LlmRole = (typeof LLM_ROLES)[number];

/** Reasoning effort of models that reason before answering. */
export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
