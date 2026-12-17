/**
 * How a knowledge task that calls a model fails (contracts 1.4.0 to 1.6.0).
 *
 * The four codes are the ones a `failed` result can carry for an `ai.*`
 * request besides `invalid_payload` and `internal`:
 *  - `llm_failed`: the model could not be called, or the call failed;
 *  - `llm_invalid_output`: the model answered out of the format twice;
 *  - `embedding_failed`: a search of the copy could not be made (for similar
 *    items, or to check a question the base should not answer). In an
 *    evaluation round, which makes its own search: the vector of a question
 *    or of a pending change could not be computed. In an audit report: the
 *    vector of an item could not be computed, or the copy could not be
 *    searched with it for the neighbours of the item. In a conversation
 *    with the auditor: the items most like the message could not be
 *    searched for;
 *  - `store_failed`: the copy could not be read (the items a search found,
 *    or the questions of the published items). In an evaluation round: the
 *    vector search of the copy failed. In an audit report: the published
 *    items the request names could not be read. In a conversation with the
 *    auditor: the items the person named, or the ones the search found,
 *    could not be read.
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
