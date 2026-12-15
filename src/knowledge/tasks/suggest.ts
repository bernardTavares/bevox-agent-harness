/**
 * `ai.suggest_answer` (contract 1.4.0): suggests the answer of a question.
 *
 * The model is shown the published items most like the question, the
 * organization's instructions (for the tone) and its services, and is asked
 * for an answer that uses only facts found there. When a fact is missing the
 * answer says so instead of inventing, and `missing` lists what was not
 * available.
 *
 * An item marked sensitive is never shown to the model: it is a subject the
 * organization keeps for a person. It does not count in `compared`, and it
 * cannot be named in `used_item_ids`.
 */
import { z } from "zod";

import {
  KNOWLEDGE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS,
  KNOWLEDGE_SUGGEST_MISSING_MAX_LENGTH,
  KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS,
  aiSuggestAnswerResultSchema,
  type AiSuggestAnswerPayload,
  type AiSuggestAnswerResult,
} from "../messages.js";

import { givenIds, resolveGivenId } from "./ids.js";
import { SUGGEST_SYSTEM_PROMPT, buildSuggestUserMessage } from "./prompts.js";
import {
  KNOWLEDGE_TASK_PURPOSES,
  runStructuredTask,
  type KnowledgeTaskDeps,
  type KnowledgeTaskOutcome,
} from "./runner.js";
import { findSimilarItems } from "./similar.js";

/** Published items looked at for one suggestion: as many as it can name as sources. */
export const SUGGEST_SIMILAR_ITEMS = KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS;

/**
 * Output tokens of one call: an answer at its limit (4,000 characters) with
 * five things that were missing, five ids and the JSON around them come to
 * some 2,200 tokens at worst.
 */
export const SUGGEST_MAX_TOKENS = 3000;

/** The JSON Schema the model is asked to answer in. */
export const SUGGEST_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    suggestion: { type: "string", minLength: 1, maxLength: KNOWLEDGE_ANSWER_MAX_LENGTH },
    missing: {
      type: "array",
      maxItems: KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS,
      items: { type: "string", minLength: 1, maxLength: KNOWLEDGE_SUGGEST_MISSING_MAX_LENGTH },
    },
    used_item_ids: {
      type: "array",
      maxItems: KNOWLEDGE_SUGGEST_USED_ITEM_IDS_MAX_ITEMS,
      items: { type: "string" },
    },
  },
  required: ["suggestion", "missing", "used_item_ids"],
  additionalProperties: false,
};

// The shape only. The limits are the ones of the contract, checked on the
// result the task builds from the answer.
const answerSchema = z.object({
  suggestion: z.string(),
  missing: z.array(z.string()).nullish(),
  used_item_ids: z.array(z.string()).nullish(),
});

export async function suggestAnswer(
  deps: KnowledgeTaskDeps,
  organizationId: string,
  payload: AiSuggestAnswerPayload,
): Promise<KnowledgeTaskOutcome<AiSuggestAnswerResult>> {
  const similar = await findSimilarItems(deps, {
    organizationId,
    text: payload.question,
    limit: SUGGEST_SIMILAR_ITEMS,
  });
  const shown = similar.filter((item) => !item.sensitive);
  const shownIds = givenIds(shown.map((item) => item.itemId));

  const { value, usage } = await runStructuredTask(deps.gateway, {
    purpose: KNOWLEDGE_TASK_PURPOSES.suggest,
    organizationId,
    system: SUGGEST_SYSTEM_PROMPT,
    user: buildSuggestUserMessage({
      locale: payload.locale,
      question: payload.question,
      category: payload.category,
      instructions: payload.instructions,
      services: payload.services,
      items: shown,
    }),
    responseSchema: SUGGEST_RESPONSE_SCHEMA,
    maxTokens: SUGGEST_MAX_TOKENS,
    answerSchema,
    accept: (answer) => {
      // Only an item that was shown can be a source; any other id is dropped.
      const used = new Set<string>();
      for (const written of answer.used_item_ids ?? []) {
        const itemId = resolveGivenId(shownIds, written);
        if (itemId !== undefined) used.add(itemId);
      }
      const result = aiSuggestAnswerResultSchema.safeParse({
        suggestion: answer.suggestion.trim(),
        missing: (answer.missing ?? [])
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "")
          .slice(0, KNOWLEDGE_SUGGEST_MISSING_MAX_ITEMS),
        used_item_ids: [...used],
        compared: shown.length,
      });
      return result.success ? result.data : null;
    },
  });

  return { result: value, usage };
}
