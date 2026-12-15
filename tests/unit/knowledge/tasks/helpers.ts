/**
 * Fakes shared by the tests of the knowledge tasks: a search copy in memory
 * (a retriever and a reader over the same items) and a model response.
 * Every id and every text here is invented.
 */
import { vi } from "vitest";

import type { LLMResponse } from "../../../../src/integration/llm-gateway.js";
import type { FaqItemContent, FaqItemReader } from "../../../../src/knowledge/faq-index-store.js";
import type { RetrieveOptions, RetrievedChunk, Retriever } from "../../../../src/rag/types.js";

export const ORG = "22222222-2222-4222-8222-222222222222";
export const OTHER_ORG = "99999999-9999-4999-8999-999999999999";
export const ITEM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const ITEM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const ITEM_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
/** An id that is in no copy. */
export const UNKNOWN_ITEM = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

/** A model response with the given text. 1200 and 85 tokens of gpt-4o-mini cost 231 micros. */
export function response(content: string | null, over: Partial<LLMResponse> = {}): LLMResponse {
  return {
    content,
    tool_calls: [],
    usage: { input_tokens: 1200, output_tokens: 85, total_tokens: 1285 },
    model: "gpt-4o-mini",
    provider: "openai",
    latency_ms: 1,
    ...over,
  };
}

/** The usage of one `response()`. */
export const ONE_CALL_USAGE = {
  input_tokens: 1200,
  output_tokens: 85,
  cost_usd_micros: 231,
  model: "gpt-4o-mini",
};

/** The usage of two of them. */
export const TWO_CALLS_USAGE = {
  input_tokens: 2400,
  output_tokens: 170,
  cost_usd_micros: 462,
  model: "gpt-4o-mini",
};

/** The usage of that many `response()`. */
export function usageOfCalls(calls: number) {
  return {
    input_tokens: 1200 * calls,
    output_tokens: 85 * calls,
    cost_usd_micros: 231 * calls,
    model: "gpt-4o-mini",
  };
}

export function item(itemId: string, over: Partial<FaqItemContent> = {}): FaqItemContent {
  const letter = itemId.slice(0, 1).toUpperCase();
  return {
    itemId,
    question: `Question ${letter}?`,
    content: `Question ${letter}?\nAnswer ${letter}.`,
    sensitive: false,
    ...over,
  };
}

/**
 * A search copy of one organization: the search returns one chunk per item,
 * in the order given (best first), and the reader returns their documents
 * and their questions. Another organization finds nothing.
 */
export function makeCopy(items: FaqItemContent[], organizationId = ORG) {
  const retrieve = vi.fn<Retriever["retrieve"]>(async (opts: RetrieveOptions) => {
    if (opts.organizationId !== organizationId) return [];
    return items.slice(0, opts.topK ?? items.length).map(
      (found, index): RetrievedChunk => ({
        chunkId: index + 1,
        documentId: index + 1,
        content: found.content,
        score: 0.9 - index * 0.01,
        source: "faq",
        title: found.question,
        metadata: { item_id: found.itemId, sensitive: found.sensitive },
      }),
    );
  });
  const readItems = vi.fn<FaqItemReader["readItems"]>(async (askedOrganizationId, itemIds) =>
    askedOrganizationId === organizationId
      ? items.filter((candidate) => itemIds.includes(candidate.itemId))
      : [],
  );
  const readQuestions = vi.fn<FaqItemReader["readQuestions"]>(async (askedOrganizationId, limit) =>
    askedOrganizationId === organizationId
      ? items.slice(0, limit).map((candidate) => candidate.question)
      : [],
  );
  return {
    retriever: { retrieve },
    store: { readItems, readQuestions },
    retrieve,
    readItems,
    readQuestions,
  };
}

/** The content of every block of that name in a user message, in order. */
export function blocks(message: string, name: string): string[] {
  const pattern = new RegExp(`<${name}(?: id="[^"]*")?>\\n([\\s\\S]*?)\\n</${name}>`, "g");
  return [...message.matchAll(pattern)].map((match) => match[1] ?? "");
}

/** The ids of every block of that name in a user message, in order. */
export function blockIds(message: string, name: string): string[] {
  return [...message.matchAll(new RegExp(`<${name} id="([^"]*)">`, "g"))].map((m) => m[1] ?? "");
}
