import { estimateTokens } from "../../context/tokenizer.js";
import { isSensitiveChunk } from "../../knowledge/signals.js";
import type { Retriever } from "../../rag/types.js";
import { splitConversation, type ConversationTurn } from "../conversation.js";

import type { KnowledgePolicy } from "./resolve.js";

/** The knowledge source a profile consults. */
export const KNOWLEDGE_SOURCE = "faq";
export const KNOWLEDGE_QUERY_MAX_CHARS = 1_000;

const BLOCK_HEADER =
  "Knowledge base excerpts retrieved for the customer's message, most relevant first. Use them as the source for facts.";

/** What identifies a match: where it came from and how close it was. No text. */
export interface KnowledgeSource {
  documentId: number;
  chunkId: number;
  score: number;
}

export interface KnowledgeExcerpt extends KnowledgeSource {
  title: string | undefined;
  content: string;
}

export type KnowledgeConsult =
  /** No consult was due: the model decides, the intent is not listed, or there is nothing to search with. */
  | { status: "skipped" }
  | { status: "found"; excerpts: KnowledgeExcerpt[]; block: string }
  /**
   * A match at or above the minimum score belongs to an item marked
   * sensitive: nothing is used and the conversation goes to a person.
   * `excerpts` are those matches, best first, by ids and score only. This
   * status never carries a title, a content or a block.
   */
  | { status: "sensitive"; excerpts: KnowledgeSource[] }
  /** The search ran and nothing reached the minimum score. */
  | { status: "none" }
  /** The search could not run. */
  | { status: "unavailable"; reason: string };

export interface ConsultInput {
  policy: KnowledgePolicy;
  intent: string;
  /** The dispatched conversation, oldest first. */
  turns: readonly ConversationTurn[];
  organizationId: string;
  /** undefined when retrieval is not enabled in this process. */
  retriever: Retriever | undefined;
  /** Process defaults, used when the profile sets no limit of its own. */
  defaults: { topK: number; minScore: number };
}

function renderExcerpt(excerpt: KnowledgeExcerpt, position: number): string {
  const heading = excerpt.title ? `[${position}] ${excerpt.title}` : `[${position}]`;
  return `${heading}\n${excerpt.content}`;
}

/** The excerpts as they enter the prompt, after the profile's own instructions. */
export function renderKnowledgeBlock(excerpts: readonly KnowledgeExcerpt[]): string {
  return [BLOCK_HEADER, ...excerpts.map((excerpt, i) => renderExcerpt(excerpt, i + 1))].join(
    "\n\n",
  );
}

/**
 * The system prompt of the agent with the knowledge block after it: what the
 * model reads when a consult found excerpts. One definition for the
 * execution and for the evaluation round of the knowledge queues, which
 * answers a test question as an execution would.
 */
export function appendKnowledgeBlock(systemPrompt: string, block: string): string {
  return `${systemPrompt}\n\n${block}`;
}

/**
 * Keeps the excerpts that fit in the budget, best first. An excerpt that does
 * not fit whole is left out. If not even the best one fits, it is kept, cut.
 */
function fitToBudget(ranked: KnowledgeExcerpt[], maxTokens: number): KnowledgeExcerpt[] {
  const kept: KnowledgeExcerpt[] = [];
  let used = 0;
  for (const excerpt of ranked) {
    const cost = estimateTokens(renderExcerpt(excerpt, kept.length + 1));
    if (used + cost > maxTokens) continue;
    kept.push(excerpt);
    used += cost;
  }
  if (kept.length > 0) return kept;

  const best = ranked[0];
  if (!best) return [];
  let content = best.content;
  while (content.length > 1 && estimateTokens(renderExcerpt({ ...best, content }, 1)) > maxTokens) {
    content = content.slice(0, Math.floor(content.length * 0.8));
  }
  return [{ ...best, content }];
}

/**
 * The text the consult searches with: what the customer said and is still
 * waiting an answer for, cut to the limit. Empty when there is nothing to
 * search with. It is customer speech: keep it out of logs and trace steps.
 */
export function consultQuery(turns: readonly ConversationTurn[]): string {
  return splitConversation(turns)
    .pending.map((turn) => turn.content)
    .join("\n")
    .trim()
    .slice(0, KNOWLEDGE_QUERY_MAX_CHARS);
}

/**
 * The automatic consult of a profile: searches the organization's knowledge
 * base with what the customer is waiting an answer for, before the first step
 * of the agent.
 */
export async function consultKnowledge(input: ConsultInput): Promise<KnowledgeConsult> {
  const { policy } = input;
  if (policy.mode !== "auto") return { status: "skipped" };
  if (policy.intents && !policy.intents.includes(input.intent)) return { status: "skipped" };

  const query = consultQuery(input.turns);
  if (query.length === 0) return { status: "skipped" };

  if (!input.retriever) {
    return { status: "unavailable", reason: "retrieval is not enabled in this process" };
  }

  const minScore = policy.minScore ?? input.defaults.minScore;
  let chunks;
  try {
    chunks = await input.retriever.retrieve({
      query,
      organizationId: input.organizationId,
      source: KNOWLEDGE_SOURCE,
      topK: policy.topK ?? input.defaults.topK,
      minScore,
    });
  } catch (err) {
    return { status: "unavailable", reason: err instanceof Error ? err.message : String(err) };
  }

  const matches = chunks
    .filter((chunk) => chunk.score >= minScore)
    .sort((a, b) => b.score - a.score);

  // One sensitive match among the ones that would be used is enough: the
  // model gets no excerpt at all, not even the ones that are not sensitive.
  // A sensitive chunk below the minimum score was not a match and does not
  // count. Decided before the token budget: a sensitive match counts even
  // when its excerpt would not have fit.
  const sensitive = matches.filter(isSensitiveChunk);
  if (sensitive.length > 0) {
    return {
      status: "sensitive",
      excerpts: sensitive.map((chunk) => ({
        documentId: chunk.documentId,
        chunkId: chunk.chunkId,
        score: chunk.score,
      })),
    };
  }

  const ranked = matches.map((chunk) => ({
    documentId: chunk.documentId,
    chunkId: chunk.chunkId,
    score: chunk.score,
    title: chunk.title,
    content: chunk.content,
  }));
  if (ranked.length === 0) return { status: "none" };

  const excerpts = fitToBudget(ranked, policy.maxTokens);
  return { status: "found", excerpts, block: renderKnowledgeBlock(excerpts) };
}
