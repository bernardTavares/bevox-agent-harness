/**
 * What is kept of a finding of the auditor of the knowledge base (contract
 * 1.6.0): the rules the report (`./audit.ts`) and the conversation
 * (`./audit-chat.ts`) share. A finding of the report and the proposal of a
 * conversation are the same object, asked for in the same format and
 * accepted by the same code.
 *
 * The model writes; the code decides what is kept. Of one finding, read
 * against the items the model was shown:
 *  - an id is one of the items shown, whatever its letters and the spaces
 *    around it; one that is not is dropped from the finding;
 *  - a finding left with fewer than 2 different items is dropped;
 *  - the explanation is trimmed, and cut at the limit of the contract. A
 *    finding with none is dropped: the contract carries no finding without
 *    one;
 *  - each item goes with the version that was read.
 * A fix is a proposal the backend may apply, so it is kept only when it is
 * sound. It loses, and its finding stays with no fix, when:
 *  - it is not one of the two kinds with every key of its kind;
 *  - an id of it is not one of the items of its finding;
 *  - its question or its answer, once trimmed, is empty or over the limit of
 *    the contract. A text over the limit is not cut: half an answer is
 *    another answer;
 *  - it is a rewrite of an item in review, or a merge whose item that stays
 *    is in review: an item in review is not published;
 *  - it is a merge whose items, the one that stays and the ones archived,
 *    are not all sensitive or all not sensitive;
 *  - the contract refuses it for another reason: a merge that archives
 *    nothing, or that archives the item it keeps.
 *
 * Nothing here calls a model or logs, and nothing here throws: what cannot
 * be kept is left out.
 */
import { z } from "zod";

import {
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH,
  KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS,
  KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS,
  KNOWLEDGE_AUDIT_FINDING_TYPES,
  KNOWLEDGE_AUDIT_FIX_KINDS,
  KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS,
  KNOWLEDGE_AUDIT_SEVERITIES,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  aiAuditFindingSchema,
  type AiAuditFinding,
  type AiAuditFix,
} from "../messages.js";

import { givenIds, resolveGivenId } from "./ids.js";

/** One item a finding can be about: what the rules of a finding read of it. */
export interface AuditFindingItem {
  /** The id, as the result carries it. */
  itemId: string;
  /** The version that was read. */
  versionId: string;
  /** Not published. */
  inReview: boolean;
  sensitive: boolean;
}

/**
 * The JSON Schema one finding is asked for in. The fix is flat, with the
 * keys of the two kinds side by side, and is left out or `null` when there
 * is none: which keys a kind needs is said in the system prompt and checked
 * on the answer.
 */
export const AUDIT_FINDING_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    type: { type: "string", enum: [...KNOWLEDGE_AUDIT_FINDING_TYPES] },
    severity: { type: "string", enum: [...KNOWLEDGE_AUDIT_SEVERITIES] },
    item_ids: {
      type: "array",
      minItems: KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS,
      maxItems: KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS,
      items: { type: "string" },
    },
    explanation: {
      type: "string",
      minLength: 1,
      maxLength: KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH,
    },
    fix: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...KNOWLEDGE_AUDIT_FIX_KINDS] },
        item_id: { type: "string" },
        keep_item_id: { type: "string" },
        archive_item_ids: {
          type: "array",
          maxItems: KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS,
          items: { type: "string" },
        },
        question: { type: "string", minLength: 1, maxLength: KNOWLEDGE_QUESTION_MAX_LENGTH },
        answer: { type: "string", minLength: 1, maxLength: KNOWLEDGE_ANSWER_MAX_LENGTH },
      },
      required: ["kind", "question", "answer"],
      additionalProperties: false,
    },
  },
  required: ["type", "severity", "item_ids", "explanation"],
  additionalProperties: false,
};

/**
 * The shape of a finding as the model writes it, and nothing more. A fix is
 * read apart, since one that cannot be kept loses alone. The limits, and
 * what a finding and a fix may name, are decided by `findingOf`.
 */
export const writtenFindingSchema = z.object({
  type: z.enum(KNOWLEDGE_AUDIT_FINDING_TYPES),
  severity: z.enum(KNOWLEDGE_AUDIT_SEVERITIES),
  item_ids: z.array(z.string()),
  explanation: z.string(),
  fix: z.unknown().optional(),
});

export type WrittenFinding = z.infer<typeof writtenFindingSchema>;

const fixText = { question: z.string(), answer: z.string() };

// The shape of each kind of fix, and a key of the other kind is ignored.
const writtenFixSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("rewrite"), item_id: z.string(), ...fixText }),
  z.object({
    kind: z.literal("merge"),
    keep_item_id: z.string(),
    archive_item_ids: z.array(z.string()),
    ...fixText,
  }),
]);

/**
 * The item a model named, among the ones it could name: an id is looked up
 * without regard to its letters or to the spaces around it. Nothing when it
 * named an item that is not one of them.
 */
function namedItem(
  written: string,
  among: readonly AuditFindingItem[],
): AuditFindingItem | undefined {
  const itemId = resolveGivenId(givenIds(among.map((item) => item.itemId)), written);
  return among.find((item) => item.itemId === itemId);
}

/** A text of a fix as a result carries it, or nothing: empty, or over its limit. */
function fixTextOf(written: string, maxLength: number): string | null {
  const text = written.trim();
  return text.length < 1 || text.length > maxLength ? null : text;
}

/**
 * The fix a finding keeps, or nothing. `about` are the items of the finding:
 * a fix names no other.
 */
function fixOf(written: unknown, about: readonly AuditFindingItem[]): AiAuditFix | null {
  if (written === null || written === undefined) return null;
  const parsed = writtenFixSchema.safeParse(written);
  if (!parsed.success) return null;
  const fix = parsed.data;

  const question = fixTextOf(fix.question, KNOWLEDGE_QUESTION_MAX_LENGTH);
  const answer = fixTextOf(fix.answer, KNOWLEDGE_ANSWER_MAX_LENGTH);
  if (question === null || answer === null) return null;

  if (fix.kind === "rewrite") {
    const item = namedItem(fix.item_id, about);
    // An item in review is not published: there is no published text to rewrite.
    if (item === undefined || item.inReview) return null;
    return { kind: "rewrite", item_id: item.itemId, question, answer };
  }

  const keep = namedItem(fix.keep_item_id, about);
  // An item in review cannot be the one that stays.
  if (keep === undefined || keep.inReview) return null;
  const archive: AuditFindingItem[] = [];
  for (const id of fix.archive_item_ids) {
    const item = namedItem(id, about);
    if (item === undefined) return null;
    // An item named twice is archived once.
    if (!archive.includes(item)) archive.push(item);
  }
  // A sensitive item is never merged with one that is not.
  if (archive.some((item) => item.sensitive !== keep.sensitive)) return null;
  return {
    kind: "merge",
    keep_item_id: keep.itemId,
    archive_item_ids: archive.map((item) => item.itemId),
    question,
    answer,
  };
}

/**
 * What is kept of one finding the model wrote, or nothing. `shown` are the
 * items the model was shown when it wrote it, each with the version that was
 * read, whether it is in review and whether it is sensitive: a finding is
 * about no other.
 */
export function findingOf(
  written: WrittenFinding,
  shown: readonly AuditFindingItem[],
): AiAuditFinding | null {
  // An id that was not shown is dropped, and an item named twice counts once.
  const items = [...new Set(written.item_ids.flatMap((id) => namedItem(id, shown) ?? []))];
  if (items.length < KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS) return null;

  const finding = {
    type: written.type,
    severity: written.severity,
    items: items.map((item) => ({ item_id: item.itemId, version_id: item.versionId })),
    explanation: written.explanation
      .trim()
      .slice(0, KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH)
      .trimEnd(),
  };
  // The contract has the last word: a fix it refuses loses, and a finding it
  // refuses with no fix is dropped.
  const fix = fixOf(written.fix, items);
  for (const proposed of fix === null ? [null] : [fix, null]) {
    const checked = aiAuditFindingSchema.safeParse({ ...finding, fix: proposed });
    if (checked.success) return checked.data;
  }
  return null;
}
