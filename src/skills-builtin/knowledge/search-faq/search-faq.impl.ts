import type { AgentExecutionContext } from "../../../agents/execution-context.js";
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
   * The search matched an item marked sensitive. `results` is then empty on
   * purpose: nothing of the match is returned, and the execution ends with a
   * person. False in every other case.
   */
  sensitive: boolean;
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
  const minScore = p.minScore ?? 0.5;

  const retriever = getRetriever();
  if (!retriever) {
    return { success: true, data: data({ degraded: true }) };
  }

  try {
    const chunks = await retriever.retrieve({
      query: p.query,
      organizationId: context.organizationId,
      source: "faq",
      topK: limit,
      minScore,
    });

    // One sensitive match withholds the whole list, the chunks that are not
    // sensitive included: the model gets nothing to answer with, and the
    // handler ends the execution with a person.
    const sensitive = chunks.filter(isSensitiveChunk);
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

    // The base is up and nothing matched: a gap. The retriever only returns
    // what reached the minimum score, so an empty list carries no score.
    // The query is customer speech: it goes to the signals, never to a log.
    if (chunks.length === 0 && context.knowledgeSignals) {
      recordGap(context.knowledgeSignals, { mode: "tool", query: p.query, best_score: null });
    }

    const results: SearchFaqResult[] = chunks.map((c) => ({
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
