/**
 * `ai.triage` (contract 1.4.0): what to do with a customer search that
 * found no answer.
 *
 * The model is shown the search text and the candidate questions the
 * organization already has, and answers one of three things: the search asks
 * what a candidate asks (`match`), it is a new question (`new`, rewritten as
 * a clean, general question with no personal data), or it cannot be used
 * (`discard`).
 *
 * The search text is customer speech. A new question is read by other
 * people, so what the model wrote is checked by a rule, in code
 * (`./personal-data.ts`): a new question, or its category, that holds an
 * e-mail address or a long run of digits is discarded as `personal_data`.
 * That is a result, not a failure: the model answered in the format and is
 * not asked again.
 *
 * This task does not read the search copy: the candidates come in the
 * request.
 */
import { z } from "zod";

import {
  KNOWLEDGE_CATEGORY_MAX_LENGTH,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  KNOWLEDGE_TRIAGE_DISCARD_REASONS,
  KNOWLEDGE_TRIAGE_OUTCOMES,
  aiTriageResultSchema,
  type AiTriagePayload,
  type AiTriageResult,
} from "../messages.js";

import { givenIds, resolveGivenId } from "./ids.js";
import { hasPersonalData } from "./personal-data.js";
import { TRIAGE_SYSTEM_PROMPT, buildTriageUserMessage } from "./prompts.js";
import {
  KNOWLEDGE_TASK_PURPOSES,
  runStructuredTask,
  type KnowledgeTaskDeps,
  type KnowledgeTaskOutcome,
} from "./runner.js";

/**
 * Output tokens of one call: a question at its limit (500 characters), a
 * category and the JSON around them come to some 270 tokens at worst.
 */
export const TRIAGE_MAX_TOKENS = 400;

/**
 * The JSON Schema the model is asked to answer in. It is flat, with the keys
 * of the three outcomes side by side: which ones an outcome needs is said in
 * the system prompt and checked on the answer.
 */
export const TRIAGE_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: [...KNOWLEDGE_TRIAGE_OUTCOMES] },
    item_id: { type: "string" },
    question: { type: "string", minLength: 1, maxLength: KNOWLEDGE_QUESTION_MAX_LENGTH },
    category: { type: "string", maxLength: KNOWLEDGE_CATEGORY_MAX_LENGTH },
    reason: { type: "string", enum: [...KNOWLEDGE_TRIAGE_DISCARD_REASONS] },
  },
  required: ["outcome"],
  additionalProperties: false,
};

// The shape of each outcome only, and a key of another outcome is ignored.
// The limits are the ones of the contract, checked on the result the task
// builds from the answer.
const answerSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("match"), item_id: z.string() }),
  z.object({ outcome: z.literal("new"), question: z.string(), category: z.string().nullish() }),
  z.object({ outcome: z.literal("discard"), reason: z.enum(KNOWLEDGE_TRIAGE_DISCARD_REASONS) }),
]);

type TriageAnswer = z.infer<typeof answerSchema>;

/** The result the answer stands for, before the contract checks it. */
function resultOf(answer: TriageAnswer, candidateIds: Map<string, string>): unknown {
  switch (answer.outcome) {
    case "match": {
      // A match is with a candidate of the request: any other id is out of the format.
      const itemId = resolveGivenId(candidateIds, answer.item_id);
      return itemId === undefined ? null : { outcome: "match", item_id: itemId };
    }
    case "new": {
      const category = answer.category?.trim() ?? "";
      return {
        outcome: "new",
        question: answer.question.trim(),
        category: category === "" ? null : category,
      };
    }
    case "discard":
      return { outcome: "discard", reason: answer.reason };
  }
}

/** A new question that holds personal data is not a candidate: it is discarded. */
function withoutPersonalData(result: AiTriageResult): AiTriageResult {
  if (result.outcome !== "new") return result;
  const found =
    hasPersonalData(result.question) ||
    (result.category !== null && hasPersonalData(result.category));
  return found ? { outcome: "discard", reason: "personal_data" } : result;
}

export async function triageSearch(
  deps: Pick<KnowledgeTaskDeps, "gateway">,
  organizationId: string,
  payload: AiTriagePayload,
): Promise<KnowledgeTaskOutcome<AiTriageResult>> {
  const candidateIds = givenIds(payload.candidates.map((candidate) => candidate.item_id));

  const { value, usage } = await runStructuredTask(deps.gateway, {
    purpose: KNOWLEDGE_TASK_PURPOSES.triage,
    organizationId,
    system: TRIAGE_SYSTEM_PROMPT,
    user: buildTriageUserMessage({
      locale: payload.locale,
      text: payload.text,
      candidates: payload.candidates,
    }),
    responseSchema: TRIAGE_RESPONSE_SCHEMA,
    maxTokens: TRIAGE_MAX_TOKENS,
    answerSchema,
    accept: (answer) => {
      const result = aiTriageResultSchema.safeParse(resultOf(answer, candidateIds));
      return result.success ? result.data : null;
    },
  });

  return { result: withoutPersonalData(value), usage };
}
