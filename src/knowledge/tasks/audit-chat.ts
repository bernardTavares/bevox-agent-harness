/**
 * `ai.audit_chat` (contract 1.6.0): the conversation with the auditor of the
 * knowledge base.
 *
 * A person asks the auditor about the FAQ of their organization in their own
 * words: what the base says about a subject, whether two items say the same
 * thing. One request is one message and gets one answer, from one structured
 * call of the model of the tasks.
 *
 * What the model is shown, all of the organization of the request and of
 * the source `faq`:
 *  1. the items the person named, read from the search copy, in the order
 *     of the request. One the copy does not hold is left out, and the
 *     request goes on without it;
 *  2. then the published items most like the message (`./similar.ts`), best
 *     first, until there are `AUDIT_CHAT_MAX_ITEMS` items in all. No item
 *     comes twice;
 *  3. the earlier messages of the conversation, oldest first, and the new
 *     message.
 * Each item goes with its id, whether it is sensitive, its question and its
 * text, in the blocks a report shows them in. Every item of a conversation
 * is published, so none has a status. A sensitive item is shown like any
 * other, with its mark, as in a report. With no item at all the model is
 * still called: it answers that the base has nothing to show.
 *
 * The model writes; the code decides what is kept:
 *  - the answer is trimmed, and cut at the limit of the contract. An empty
 *    one is out of the format: the model is asked once more, and a second
 *    one fails the request;
 *  - an item the answer cites is one of the items shown, whatever the
 *    letters of its id and the spaces around it. An id that is not of one
 *    of them is dropped, none comes twice, and there are the limit of the
 *    contract at most;
 *  - the proposal is a finding of the report, and is kept by the rules of
 *    one (`./audit-finding.ts`), against the items shown, none of which is
 *    in review. Each of its items goes with the version the copy holds.
 * A proposal never costs the answer. One that is not of the shape of a
 * finding, and one those rules drop, become `proposal: null`, and the
 * answer stays. So does a proposal that names an item whose version the
 * copy does not know (a document put there by hand): that item is shown and
 * can be cited, but a finding carries each of its items at a version, and
 * there is none to give for it.
 *
 * A failure fails the request with one of the codes of the tasks: a copy
 * that cannot be read (`store_failed`), a search that cannot be made
 * (`embedding_failed`), a model call that failed after the retries of the
 * gateway (`llm_failed`), a model that answered out of the format twice
 * (`llm_invalid_output`). The copy is read and searched before the model is
 * called, so the first two cost nothing.
 *
 * Nothing here logs, and no error made here carries a message, an answer,
 * an explanation or a fix.
 */
import { z } from "zod";

import type { FaqItemContent } from "../faq-index-store.js";
import {
  KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH,
  KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS,
  aiAuditChatResultSchema,
  type AiAuditChatPayload,
  type AiAuditChatResult,
  type AiAuditFinding,
} from "../messages.js";

import {
  AUDIT_FINDING_RESPONSE_SCHEMA,
  findingOf,
  writtenFindingSchema,
  type AuditFindingItem,
} from "./audit-finding.js";
import { KnowledgeTaskError } from "./errors.js";
import { givenIds, resolveGivenId } from "./ids.js";
import { AUDIT_CHAT_SYSTEM_PROMPT, buildAuditChatUserMessage } from "./prompts.js";
import {
  KNOWLEDGE_TASK_PURPOSES,
  runStructuredTask,
  type KnowledgeTaskDeps,
  type KnowledgeTaskOutcome,
} from "./runner.js";
import { findSimilarItems } from "./similar.js";

/**
 * Items one message is answered from, at most, the named ones and the ones
 * most like the message added up: as many as an answer can name.
 */
export const AUDIT_CHAT_MAX_ITEMS = KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS;

/**
 * Output tokens of one call. An answer at its limit (2,000 characters) with
 * twenty ids, and a proposal with its explanation (500 characters), its ids
 * and a fix that rewrites a question and an answer at their limits (500 and
 * 4,000 characters), come to some 3,600 tokens at worst, by the measure of
 * `SUGGEST_MAX_TOKENS`: the limit has room for them, and stays under the
 * 4,096 output tokens some models stop at. An ordinary answer, a paragraph
 * and a few ids, is a small part of it.
 */
export const AUDIT_CHAT_MAX_TOKENS = 4000;

/**
 * The JSON Schema the model is asked to answer in. The proposal is one
 * finding, in the format the report asks for each of its findings, and is
 * left out or `null` when there is none.
 */
export const AUDIT_CHAT_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    answer: { type: "string", minLength: 1, maxLength: KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH },
    cited_item_ids: {
      type: "array",
      maxItems: KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS,
      items: { type: "string" },
    },
    proposal: AUDIT_FINDING_RESPONSE_SCHEMA,
  },
  required: ["answer", "cited_item_ids"],
  additionalProperties: false,
};

// The shape of an answer only: an answer that is not of this shape is out of
// the format, and the model is asked again. The proposal is read apart, since
// one that cannot be kept loses alone. The limits are the ones of the
// contract, checked on the result the task builds from the answer.
const answerSchema = z.object({
  answer: z.string(),
  cited_item_ids: z.array(z.string()).nullish(),
  proposal: z.unknown().optional(),
});

/** What `ai.audit_chat` returns: the result, the usage, and what the worker logs of the request. */
export interface AuditChatOutcome extends KnowledgeTaskOutcome<AiAuditChatResult> {
  /** How many items the model was shown. */
  shown: number;
}

/**
 * The items the person named that the copy holds, in the order of the
 * request, each under the id the request names it by. Throws
 * `KnowledgeTaskError` with `store_failed` when the copy cannot be read.
 */
async function readNamedItems(
  deps: Pick<KnowledgeTaskDeps, "store">,
  organizationId: string,
  itemIds: readonly string[],
): Promise<FaqItemContent[]> {
  if (itemIds.length === 0) return [];
  let read: FaqItemContent[];
  try {
    read = await deps.store.readItems(organizationId, itemIds);
  } catch (err) {
    throw new KnowledgeTaskError("store_failed", { cause: err });
  }
  const held = new Map(read.map((item) => [item.itemId.toLowerCase(), item]));
  return itemIds.flatMap((itemId) => {
    const found = held.get(itemId.toLowerCase());
    return found === undefined ? [] : [{ ...found, itemId }];
  });
}

/**
 * The proposal an answer keeps, or nothing. `shown` are the items the model
 * was shown: a proposal is about no other, and about none whose version the
 * copy does not know.
 */
function proposalOf(written: unknown, shown: readonly FaqItemContent[]): AiAuditFinding | null {
  if (written === null || written === undefined) return null;
  const parsed = writtenFindingSchema.safeParse(written);
  if (!parsed.success) return null;

  // What a proposal can be about: the items shown at a version the copy
  // knows, as published items. No item of a conversation is in review.
  const withVersion: AuditFindingItem[] = [];
  const withoutVersion = new Set<string>();
  for (const item of shown) {
    if (item.versionId === null) {
      withoutVersion.add(item.itemId);
    } else {
      withVersion.push({
        itemId: item.itemId,
        versionId: item.versionId,
        inReview: false,
        sensitive: item.sensitive,
      });
    }
  }
  // A proposal that names an item with no version is dropped whole: with
  // that item left out, it would be a proposal the model did not write.
  const shownIds = givenIds(shown.map((item) => item.itemId));
  const namesOne = (id: string): boolean => withoutVersion.has(resolveGivenId(shownIds, id) ?? "");
  if (parsed.data.item_ids.some(namesOne)) return null;

  return findingOf(parsed.data, withVersion);
}

export async function answerAuditChat(
  deps: KnowledgeTaskDeps,
  organizationId: string,
  payload: AiAuditChatPayload,
): Promise<AuditChatOutcome> {
  // Read and searched before the model is called: a copy that cannot be read
  // or searched costs nothing.
  const named = await readNamedItems(deps, organizationId, payload.item_ids);
  // Asked for a full list of its own: a named item that is among the nearest
  // does not come twice, and the whole is cut at the limit below.
  const similar = await findSimilarItems(deps, {
    organizationId,
    text: payload.message,
    limit: AUDIT_CHAT_MAX_ITEMS,
  });

  // The named items first, then the nearest, and no item twice.
  const shown: FaqItemContent[] = [];
  const seen = new Set<string>();
  for (const item of [...named, ...similar]) {
    if (shown.length >= AUDIT_CHAT_MAX_ITEMS) break;
    const key = item.itemId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    shown.push(item);
  }
  const shownIds = givenIds(shown.map((item) => item.itemId));

  const { value, usage } = await runStructuredTask(deps.gateway, {
    purpose: KNOWLEDGE_TASK_PURPOSES.auditChat,
    organizationId,
    system: AUDIT_CHAT_SYSTEM_PROMPT,
    // The version of an item is for the result: the prompt does not carry it.
    user: buildAuditChatUserMessage({
      locale: payload.locale,
      items: shown,
      history: payload.history,
      message: payload.message,
    }),
    responseSchema: AUDIT_CHAT_RESPONSE_SCHEMA,
    maxTokens: AUDIT_CHAT_MAX_TOKENS,
    answerSchema,
    accept: (written) => {
      const answer = written.answer
        .trim()
        .slice(0, KNOWLEDGE_AUDIT_CHAT_ANSWER_MAX_LENGTH)
        .trimEnd();
      // An answer with no text answers nothing: out of the format.
      if (answer === "") return null;

      // Only an item that was shown can be cited; any other id is dropped.
      const cited = new Set<string>();
      for (const id of written.cited_item_ids ?? []) {
        const itemId = resolveGivenId(shownIds, id);
        if (itemId !== undefined) cited.add(itemId);
      }

      // The contract has the last word on the result.
      const result = aiAuditChatResultSchema.safeParse({
        answer,
        cited_item_ids: [...cited].slice(0, KNOWLEDGE_AUDIT_CHAT_CITED_ITEM_IDS_MAX_ITEMS),
        proposal: proposalOf(written.proposal, shown),
      });
      return result.success ? result.data : null;
    },
  });

  return { result: value, usage, shown: shown.length };
}
