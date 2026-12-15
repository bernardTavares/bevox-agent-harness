/**
 * How a knowledge task that calls a model fails (contract 1.4.0).
 *
 * The four codes are the ones a `failed` result can carry for an `ai.*`
 * request besides `invalid_payload` and `internal`:
 *  - `llm_failed`: the model could not be called, or the call failed;
 *  - `llm_invalid_output`: the model answered out of the format twice;
 *  - `embedding_failed`: the search for similar items could not be made;
 *  - `store_failed`: the items the search found could not be read.
 */
import { KNOWLEDGE_ERROR_MESSAGES, type KnowledgeUsage } from "../messages.js";

export type KnowledgeTaskErrorCode =
  | "llm_failed"
  | "llm_invalid_output"
  | "embedding_failed"
  | "store_failed";

/**
 * A task that failed with a code of the contract. The message is the fixed
 * sentence of the code, never the text of a provider or of the database, and
 * never content: that error is kept apart, in `cause`. `usage` is what the
 * request had already spent on the model when it failed, if anything.
 */
export class KnowledgeTaskError extends Error {
  readonly usage: KnowledgeUsage | undefined;

  constructor(
    readonly code: KnowledgeTaskErrorCode,
    details: { usage?: KnowledgeUsage; cause?: unknown } = {},
  ) {
    super(KNOWLEDGE_ERROR_MESSAGES[code], { cause: details.cause });
    this.name = "KnowledgeTaskError";
    this.usage = details.usage;
  }
}
