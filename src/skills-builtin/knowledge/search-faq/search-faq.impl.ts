import type { AgentExecutionContext } from "../../../agents/execution-context.js";
import { getEnv } from "../../../config/env.js";
import { isSensitiveChunk, recordGap } from "../../../knowledge/signals.js";
import { getRetriever } from "../../../rag/registry.js";
import type { ToolResult } from "../../../tools/types.js";

interface SearchFaqParams {
  query: string;
  limit?: number;
  minScore?: number;
}

/**
 * Version of the result's shape. A field added to it (`sensitive`) does not
 * change the version: a consumer of version 2 that ignores the field reads
 * the result as before. The version changes when a field is renamed, removed
 * or changes meaning.
 */
export const SEARCH_FAQ_SCHEMA_VERSION = 2 as const;

export interface SearchFaqResult {
  /** Same as `chunkId` (kept for consumers of version 1). */
  id: number;
  chunkId: number;
  documentId: number;
  content: string;
  title: string | undefined;
  score: number;
}

/** `data` of a successful call. */
export interface SearchFaqData {
  schema_version: typeof SEARCH_FAQ_SCHEMA_VERSION;
  /** The knowledge base is not available in this process: `results` is empty for that reason. */
  degraded: boolean;
  /**
   * The search matched an item marked sensitive: a chunk of such an item
   * scored at or above the minimum score of the process. `results` is then
   * empty on purpose: nothing of the search is returned, and the execution
   * ends with a person. False in every other case.
   */
  sensitive: boolean;
  /** Never a chunk of an item marked sensitive, whatever its score. */
  results: SearchFaqResult[];
}

function data(over: Partial<Omit<SearchFaqData, "schema_version">> = {}): SearchFaqData {
  return {
    schema_version: SEARCH_FAQ_SCHEMA_VERSION,
    degraded: false,
    sensitive: false,
    results: [],
    ...over,
  };
}

export async function execute(
  params: unknown,
  context: AgentExecutionContext,
): Promise<ToolResult> {
  const p = params as SearchFaqParams;
  if (!p.query) {
    return { success: false, error: "INVALID_PARAMS", detail: "query is required" };
  }
  const limit = Math.min(Math.max(p.limit ?? 5, 1), 20);
  // Two cuts. The one of the process (`RAG_MIN_SCORE`) decides what counts as
  // a match with an item marked sensitive; the model has no say in it. The one
  // the model asks for only decides what it gets back, and is the process's
  // when it asks for none (or for something that is not a number).
  const processMinScore = getEnv().RAG_MIN_SCORE;
  const minScore =
    typeof p.minScore === "number" && Number.isFinite(p.minScore) ? p.minScore : processMinScore;

  const retriever = getRetriever();
  if (!retriever) {
    return { success: true, data: data({ degraded: true }) };
  }

  try {
    // Searched down to the lower of the two cuts, so that a model asking for
    // a higher minimum score still sees a sensitive match the process counts.
    const chunks = await retriever.retrieve({
      query: p.query,
      organizationId: context.organizationId,
      source: "faq",
      topK: limit,
      minScore: Math.min(minScore, processMinScore),
    });

    // One sensitive match withholds the whole list, the chunks that are not
    // sensitive included: the model gets nothing to answer with, and the
    // handler ends the execution with a person. A match is a chunk at or
    // above the process's cut, whatever minimum score the model asked for: a
    // model that asks for a lower one does not make more searches end with a
    // person, and one that asks for a higher one does not make fewer.
    const sensitive = chunks.filter((c) => isSensitiveChunk(c) && c.score >= processMinScore);
    if (sensitive.length > 0) {
      if (context.knowledgeSignals) context.knowledgeSignals.sensitive = true;
      // Ids and scores only: neither the query nor any content.
      context.logger.info(
        {
          sensitive_sources: sensitive.map((c) => ({
            document_id: c.documentId,
            chunk_id: c.chunkId,
            score: c.score,
          })),
        },
        "search-faq: matched an item marked sensitive; no content returned",
      );
      return { success: true, data: data({ sensitive: true }) };
    }

    // A chunk of a sensitive item is never returned. Below the process's cut
    // it was not a match: it is left out without a word, and the rest of the
    // search goes on as if it were not in the base.
    const ordinary = chunks.filter((c) => !isSensitiveChunk(c));
    const returned = ordinary.filter((c) => c.score >= minScore);

    // The base is up and nothing is returned: a gap. Its score is the best
    // one the search saw among the chunks it may tell about, which exists
    // only when the model asked for a minimum score above the process's.
    // The query is customer speech: it goes to the signals, never to a log.
    if (returned.length === 0 && context.knowledgeSignals) {
      recordGap(context.knowledgeSignals, {
        mode: "tool",
        query: p.query,
        best_score: ordinary.length > 0 ? Math.max(...ordinary.map((c) => c.score)) : null,
      });
    }

    const results: SearchFaqResult[] = returned.map((c) => ({
      id: c.chunkId,
      chunkId: c.chunkId,
      documentId: c.documentId,
      content: c.content,
      title: c.title,
      score: c.score,
    }));
    return { success: true, data: data({ results }) };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (
      errMsg.includes("does not exist") ||
      errMsg.includes('relation "rag_chunks"') ||
      errMsg.includes('type "vector"')
    ) {
      context.logger.warn(
        { err: errMsg },
        "search-faq: RAG schema not applied — returning degraded",
      );
      return { success: true, data: data({ degraded: true }) };
    }
    return { success: false, error: "RAG_FAILURE", detail: errMsg };
  }
}
