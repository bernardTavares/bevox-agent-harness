/**
 * `ai.audit` (contract 1.6.0): the report of the auditor of the knowledge
 * base.
 *
 * The auditor looks for problems between the items of one organization's
 * FAQ: two or more items that contradict each other, that overlap, or that
 * are ambiguous together. A report:
 *  1. reads its items (`./audit-neighbours.ts`): the published ones from the
 *     search copy, at the versions the request names, and the ones in review
 *     from the request;
 *  2. finds the neighbours of each item, the other items of the report most
 *     like it, at or above a floor (`KNOWLEDGE_AUDIT_MIN_SIMILARITY`);
 *  3. makes groups of items that are alike (`./audit-groups.ts`), up to a
 *     limit (`KNOWLEDGE_AUDIT_MAX_GROUPS`);
 *  4. shows each group to the model, one structured call per group, a few
 *     calls at a time (`KNOWLEDGE_AUDIT_PARALLELISM`), over the gateway of
 *     the tasks;
 *  5. keeps what can be kept of each answer, and answers the findings.
 * Only items that are alike are ever compared: a report costs one call per
 * group, not one per pair of items.
 *
 * The model writes; the code decides what is kept. Of one answer, its first
 * findings (`AUDIT_GROUP_MAX_FINDINGS`), and of one finding:
 *  - an id is one of the group, whatever its letters and the spaces around
 *    it; one that is not of the group is dropped from the finding;
 *  - a finding left with fewer than 2 different items is dropped;
 *  - the explanation is trimmed, and cut at the limit of the contract. A
 *    finding with none is dropped: the contract carries no finding without
 *    one;
 *  - each item goes with the version that was read: the one the request
 *    names for a published item, and the one of the request for an item in
 *    review.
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
 * Of the report: the answers are put back in the order of the groups, so
 * the result does not depend on which call finished first. The same finding
 * from two groups (the same type about the same items) counts once: the one
 * of the earlier group. A report carries the limit of findings of the
 * contract at most, the most severe first, then in the order of the groups,
 * and says how many it left out.
 *
 * With fewer than 2 items read, or with no two items alike, no model is
 * called: the result has its counts and no finding.
 *
 * One failure fails the report: a copy that cannot be read (`store_failed`),
 * a vector that cannot be made or searched (`embedding_failed`), a model
 * call that failed after the retries of the gateway (`llm_failed`), a model
 * that answered out of the format twice (`llm_invalid_output`). No further
 * group is started, the calls in flight are waited for, and the report fails
 * with the code of the first failure and what every call had spent. Nothing
 * partial is returned.
 *
 * `usage` adds up every call of the report.
 *
 * Nothing here logs, and no error made here carries a question, an answer,
 * an explanation or a fix.
 */
import { z } from "zod";

import type { LLMGateway } from "../../integration/llm-gateway.js";
import {
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_AUDIT_EXPLANATION_MAX_LENGTH,
  KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS,
  KNOWLEDGE_AUDIT_FINDING_ITEMS_MAX_ITEMS,
  KNOWLEDGE_AUDIT_FINDING_ITEMS_MIN_ITEMS,
  KNOWLEDGE_AUDIT_FINDING_TYPES,
  KNOWLEDGE_AUDIT_FIX_KINDS,
  KNOWLEDGE_AUDIT_MERGE_ARCHIVE_MAX_ITEMS,
  KNOWLEDGE_AUDIT_SEVERITIES,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  aiAuditFindingSchema,
  aiAuditResultSchema,
  type AiAuditFinding,
  type AiAuditFix,
  type AiAuditPayload,
  type AiAuditResult,
  type KnowledgeAuditSeverity,
  type KnowledgeUsage,
} from "../messages.js";

import { buildAuditGroups } from "./audit-groups.js";
import {
  findAuditNeighbours,
  readAuditItems,
  type AuditItem,
  type AuditNeighbourDeps,
  type AuditReadDeps,
} from "./audit-neighbours.js";
import { KnowledgeTaskError } from "./errors.js";
import { givenIds, resolveGivenId } from "./ids.js";
import { AUDIT_SYSTEM_PROMPT, buildAuditUserMessage } from "./prompts.js";
import {
  KNOWLEDGE_TASK_PURPOSES,
  UsageMeter,
  runStructuredTask,
  type KnowledgeTaskOutcome,
} from "./runner.js";

/** Findings taken from the answer about one group, at most. */
export const AUDIT_GROUP_MAX_FINDINGS = 5;

/**
 * Output tokens of one call. A finding is one or two sentences and, when it
 * has a fix, a question and an answer of a FAQ item: a few findings with
 * their fixes are well within it. It stays under the 4,096 output tokens
 * some models stop at, which five findings that each rewrite an answer at
 * its limit (4,000 characters) would pass: such an answer comes out cut, and
 * is out of the format.
 */
export const AUDIT_MAX_TOKENS = 4000;

/**
 * The JSON Schema the model is asked to answer in. The fix is flat, with the
 * keys of the two kinds side by side, and is left out or `null` when there
 * is none: which keys a kind needs is said in the system prompt and checked
 * on the answer.
 */
export const AUDIT_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      maxItems: AUDIT_GROUP_MAX_FINDINGS,
      items: {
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
      },
    },
  },
  required: ["findings"],
  additionalProperties: false,
};

// The shape of an answer only: an answer that is not of this shape is out of
// the format, and the model is asked again. A fix is read apart, since one
// that cannot be kept loses alone. The limits, and what a finding and a fix
// may name, are decided on each finding, one at a time.
const answerSchema = z.object({
  findings: z.array(
    z.object({
      type: z.enum(KNOWLEDGE_AUDIT_FINDING_TYPES),
      severity: z.enum(KNOWLEDGE_AUDIT_SEVERITIES),
      item_ids: z.array(z.string()),
      explanation: z.string(),
      fix: z.unknown().optional(),
    }),
  ),
});

type WrittenFinding = z.infer<typeof answerSchema>["findings"][number];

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

/** The order of the findings of a report: the most severe first. */
const SEVERITY_ORDER: readonly KnowledgeAuditSeverity[] = ["high", "medium", "low"];

/** What `ai.audit` is made over. */
export interface AuditDeps extends AuditReadDeps, AuditNeighbourDeps {
  /** The gateway of the tasks, made once for the process. */
  gateway: LLMGateway;
  /** The floor of a neighbour, from 0 to 1 (`KNOWLEDGE_AUDIT_MIN_SIMILARITY`). */
  minSimilarity: number;
  /** Groups one report shows to the model, at most (`KNOWLEDGE_AUDIT_MAX_GROUPS`). */
  maxGroups: number;
  /** Groups shown to the model at the same time (`KNOWLEDGE_AUDIT_PARALLELISM`). */
  parallelism: number;
}

/**
 * The item a model named, among the ones it could name: an id is looked up
 * without regard to its letters or to the spaces around it. Nothing when it
 * named an item that is not one of them.
 */
function namedItem(written: string, among: readonly AuditItem[]): AuditItem | undefined {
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
function fixOf(written: unknown, about: readonly AuditItem[]): AiAuditFix | null {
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
  const archive: AuditItem[] = [];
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

/** What is kept of one finding the model wrote about a group, or nothing. */
function findingOf(written: WrittenFinding, group: readonly AuditItem[]): AiAuditFinding | null {
  // An id that is not of the group is dropped, and an item named twice counts once.
  const items = [...new Set(written.item_ids.flatMap((id) => namedItem(id, group) ?? []))];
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

/** What tells a finding from another: its type and the items it is about, in any order. */
function identityOf(finding: AiAuditFinding): string {
  const items = finding.items.map((item) => item.item_id.toLowerCase()).sort();
  return `${finding.type}|${items.join("|")}`;
}

/** The failure of a report as it leaves it: with what every call of the report had spent. */
function reportFailure(error: unknown, usage: KnowledgeUsage | undefined): unknown {
  if (!(error instanceof KnowledgeTaskError)) return error;
  return new KnowledgeTaskError(error.code, { usage, cause: error.cause });
}

export async function auditKnowledgeBase(
  deps: AuditDeps,
  organizationId: string,
  payload: AiAuditPayload,
): Promise<KnowledgeTaskOutcome<AiAuditResult>> {
  // Read and compared before any model is called: a copy that cannot be read
  // or searched costs nothing.
  const { items, skipped } = await readAuditItems(deps, organizationId, payload);
  const neighbourhoods = await findAuditNeighbours(deps, {
    organizationId,
    items,
    minSimilarity: deps.minSimilarity,
  });
  const grouping = buildAuditGroups(neighbourhoods, deps.maxGroups);

  const byId = new Map(items.map((item) => [item.itemId.toLowerCase(), item]));
  const groups = grouping.groups.map((group) =>
    group.itemIds.flatMap((itemId) => byId.get(itemId.toLowerCase()) ?? []),
  );
  const counts = {
    audited: items.length,
    skipped,
    groups: groups.length,
    groups_left_out: grouping.leftOut,
  };

  const meter = new UsageMeter();
  // What the groups in flight share: where the next one starts, and the
  // first failure, which is the one of the report.
  const state: { next: number; failure: { error: unknown } | undefined } = {
    next: 0,
    failure: undefined,
  };
  const answers = new Array<AiAuditFinding[] | undefined>(groups.length);
  /** Takes the next group until there is none, or until the report fails. */
  const work = async (): Promise<void> => {
    while (state.failure === undefined && state.next < groups.length) {
      const index = state.next++;
      const group = groups[index];
      if (group === undefined) continue;
      try {
        const { value } = await runStructuredTask(
          deps.gateway,
          {
            purpose: KNOWLEDGE_TASK_PURPOSES.audit,
            organizationId,
            system: AUDIT_SYSTEM_PROMPT,
            user: buildAuditUserMessage({ locale: payload.locale, items: group }),
            responseSchema: AUDIT_RESPONSE_SCHEMA,
            maxTokens: AUDIT_MAX_TOKENS,
            answerSchema,
            accept: (answer) =>
              answer.findings
                .slice(0, AUDIT_GROUP_MAX_FINDINGS)
                .flatMap((written) => findingOf(written, group) ?? []),
          },
          meter,
        );
        answers[index] = value;
      } catch (error) {
        // A group that fails after the first failure adds nothing.
        state.failure ??= { error };
      }
    }
  };
  // With no group there is no call to make, and no worker is started.
  const parallel = Math.min(Math.max(1, Math.floor(deps.parallelism) || 1), groups.length);
  await Promise.all(Array.from({ length: parallel }, () => work()));

  if (state.failure !== undefined) throw reportFailure(state.failure.error, meter.usage());

  // In the order of the groups, whichever call finished first: of a finding
  // that two groups report, the one of the earlier group stays.
  const known = new Set<string>();
  const distinct = answers
    .flatMap((ofGroup) => ofGroup ?? [])
    .filter((finding) => {
      const identity = identityOf(finding);
      if (known.has(identity)) return false;
      known.add(identity);
      return true;
    });
  // The most severe first; within one severity, the order of the groups.
  const ranked = SEVERITY_ORDER.flatMap((severity) =>
    distinct.filter((finding) => finding.severity === severity),
  );
  const findings = ranked.slice(0, KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS);

  const result = aiAuditResultSchema.safeParse({
    ...counts,
    findings,
    findings_left_out: ranked.length - findings.length,
  });
  const usage = meter.usage();
  // Every finding was checked on its own: a result the contract refuses is
  // made of what the model wrote, and nothing of it is returned.
  if (!result.success) throw new KnowledgeTaskError("llm_invalid_output", { usage });
  return {
    result: result.data,
    ...(usage === undefined ? {} : { usage }),
    calls: meter.calls,
  };
}
