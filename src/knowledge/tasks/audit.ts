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
 * findings (`AUDIT_GROUP_MAX_FINDINGS`). Of one finding and of its fix, what
 * the rules of `./audit-finding.ts` keep, which the conversation with the
 * auditor follows too. Here the items a finding can be about are the ones
 * of its group, and each goes with the version that was read: the one the
 * request names for a published item, and the one of the request for an
 * item in review. A finding left with fewer than 2 of them, or with no
 * explanation, is dropped; a fix that is not sound loses, and its finding
 * stays with no fix.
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
  KNOWLEDGE_AUDIT_FINDINGS_MAX_ITEMS,
  aiAuditResultSchema,
  type AiAuditFinding,
  type AiAuditPayload,
  type AiAuditResult,
  type KnowledgeAuditSeverity,
  type KnowledgeUsage,
} from "../messages.js";

import { AUDIT_FINDING_RESPONSE_SCHEMA, findingOf, writtenFindingSchema } from "./audit-finding.js";
import { buildAuditGroups } from "./audit-groups.js";
import {
  findAuditNeighbours,
  readAuditItems,
  type AuditNeighbourDeps,
  type AuditReadDeps,
} from "./audit-neighbours.js";
import { KnowledgeTaskError } from "./errors.js";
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
 * The JSON Schema the model is asked to answer in: a list of findings, each
 * in the format of one (`AUDIT_FINDING_RESPONSE_SCHEMA`).
 */
export const AUDIT_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      maxItems: AUDIT_GROUP_MAX_FINDINGS,
      items: AUDIT_FINDING_RESPONSE_SCHEMA,
    },
  },
  required: ["findings"],
  additionalProperties: false,
};

// The shape of an answer only: an answer that is not of this shape is out of
// the format, and the model is asked again. The limits, and what a finding
// and its fix may name, are decided on each finding, one at a time.
const answerSchema = z.object({ findings: z.array(writtenFindingSchema) });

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
            // A finding is about the items of its group, and no other.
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
