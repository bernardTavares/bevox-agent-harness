/**
 * `ai.validate` (contract 1.4.0): compares the version of an item that is
 * being edited with the published items.
 *
 * The model is shown the question and the answer of the version and the
 * published items most like them, and reports a finding for each real
 * problem between the version and one item: a contradiction, an overlap or
 * an ambiguity.
 *
 * The item itself is never among the items: its published text would only be
 * the version before the edit. Items marked sensitive are compared like any
 * other, since a version that contradicts one of them is a finding too.
 *
 * With no published item to compare with, no model is called: the version
 * is consistent with nothing.
 */
import { z } from "zod";

import {
  KNOWLEDGE_VALIDATE_COMPARED_MAX,
  KNOWLEDGE_VALIDATE_EXPLANATION_MAX_LENGTH,
  KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS,
  KNOWLEDGE_VALIDATE_FINDING_TYPES,
  KNOWLEDGE_VALIDATE_VERDICTS,
  aiValidateResultSchema,
  type AiValidateFinding,
  type AiValidatePayload,
  type AiValidateResult,
} from "../messages.js";

import { givenIds, resolveGivenId } from "./ids.js";
import { VALIDATE_SYSTEM_PROMPT, buildValidateUserMessage } from "./prompts.js";
import {
  KNOWLEDGE_TASK_PURPOSES,
  runStructuredTask,
  type KnowledgeTaskDeps,
  type KnowledgeTaskOutcome,
} from "./runner.js";
import { findSimilarItems } from "./similar.js";

/** Published items one version is compared with, at most: the limit of `compared`. */
export const VALIDATE_SIMILAR_ITEMS = KNOWLEDGE_VALIDATE_COMPARED_MAX;

/**
 * Output tokens of one call. Twenty findings of one or two sentences each
 * are about half of it; it stays under the 4,096 output tokens some models
 * stop at, which twenty findings with every explanation at its limit (500
 * characters) would pass.
 */
export const VALIDATE_MAX_TOKENS = 4000;

/** The JSON Schema the model is asked to answer in. */
export const VALIDATE_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: [...KNOWLEDGE_VALIDATE_VERDICTS] },
    findings: {
      type: "array",
      maxItems: KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS,
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: [...KNOWLEDGE_VALIDATE_FINDING_TYPES] },
          item_id: { type: "string" },
          explanation: {
            type: "string",
            minLength: 1,
            maxLength: KNOWLEDGE_VALIDATE_EXPLANATION_MAX_LENGTH,
          },
        },
        required: ["type", "item_id", "explanation"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "findings"],
  additionalProperties: false,
};

// The shape only. The limits, and the rule that the list follows the
// verdict, are the ones of the contract, checked on the result the task
// builds from the answer.
const answerSchema = z.object({
  verdict: z.enum(KNOWLEDGE_VALIDATE_VERDICTS),
  findings: z
    .array(
      z.object({
        type: z.enum(KNOWLEDGE_VALIDATE_FINDING_TYPES),
        item_id: z.string(),
        explanation: z.string(),
      }),
    )
    .nullish(),
});

/** The text of the version the similar items are searched for: its question and its answer. */
function versionText(payload: AiValidatePayload): string {
  return payload.answer === null ? payload.question : `${payload.question}\n${payload.answer}`;
}

export async function validateItem(
  deps: KnowledgeTaskDeps,
  organizationId: string,
  payload: AiValidatePayload,
): Promise<KnowledgeTaskOutcome<AiValidateResult>> {
  const compared = await findSimilarItems(deps, {
    organizationId,
    text: versionText(payload),
    limit: VALIDATE_SIMILAR_ITEMS,
    excludeItemId: payload.item_id,
  });
  if (compared.length === 0) {
    return { result: { verdict: "consistent", compared: 0, findings: [] } };
  }
  const comparedIds = givenIds(compared.map((item) => item.itemId));

  const { value, usage } = await runStructuredTask(deps.gateway, {
    purpose: KNOWLEDGE_TASK_PURPOSES.validate,
    organizationId,
    system: VALIDATE_SYSTEM_PROMPT,
    user: buildValidateUserMessage({
      locale: payload.locale,
      question: payload.question,
      answer: payload.answer,
      items: compared,
    }),
    responseSchema: VALIDATE_RESPONSE_SCHEMA,
    maxTokens: VALIDATE_MAX_TOKENS,
    answerSchema,
    accept: (answer) => {
      // A finding is about a compared item; one about any other id is dropped.
      const findings: AiValidateFinding[] = [];
      for (const finding of answer.findings ?? []) {
        const itemId = resolveGivenId(comparedIds, finding.item_id);
        if (itemId === undefined) continue;
        findings.push({
          type: finding.type,
          item_id: itemId,
          explanation: finding.explanation.trim(),
        });
      }
      // The contract refuses a verdict its list does not agree with: `findings`
      // with no finding left is out of the format, and so is `consistent` with
      // a finding about a compared item.
      const result = aiValidateResultSchema.safeParse({
        verdict: answer.verdict,
        compared: compared.length,
        findings: findings.slice(0, KNOWLEDGE_VALIDATE_FINDINGS_MAX_ITEMS),
      });
      return result.success ? result.data : null;
    },
  });

  return { result: value, usage };
}
