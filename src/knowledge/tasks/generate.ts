/**
 * `ai.generate_questions` (contract 1.5.0): writes test questions for the
 * FAQ of an organization.
 *
 * Two sorts of question. For each item of the request, different ways a
 * customer could ask what the item answers: the items go to the model in
 * groups, one call for each group, one group at a time. And questions the
 * base does not answer: one more call, in which the model is shown what the
 * base covers (the questions of the items of the request and the questions
 * of published items, read from the search copy) and asked for plausible
 * questions that none of it answers.
 *
 * The model writes; the code decides what is kept. A question is left out,
 * and counted in `dropped`, when:
 *  - it names an item that is not of its group;
 *  - once trimmed it is empty or longer than a question can be;
 *  - it is a repeat: equal, but for case and spaces, to the own question of
 *    its item, to a question the request lists as existing (of any item, or
 *    outside the base) or to one this request already kept;
 *  - its item, or the part outside the base, already has as many questions
 *    as it asked for;
 *  - it was written as one the base does not answer and a search of the
 *    copy finds something for it: the base does answer something like it.
 *
 * An item marked sensitive gets questions like any other: what to expect of
 * them is for the backend to say. The mark is not shown to the model.
 *
 * Nothing partial: a call that fails, or a search that cannot be made, fails
 * the request, with what every model call before it had spent. The copy is
 * read before the first call, so a copy that cannot be read costs nothing.
 *
 * Nothing here logs.
 */
import { z } from "zod";

import type { LLMGateway } from "../../integration/llm-gateway.js";
import type { RetrievedChunk, Retriever } from "../../rag/types.js";
import { FAQ_SOURCE, type FaqItemReader } from "../faq-index-store.js";
import {
  KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX,
  KNOWLEDGE_QUESTION_MAX_LENGTH,
  type AiGenerateQuestionsItem,
  type AiGenerateQuestionsPayload,
  type AiGenerateQuestionsResult,
  type AiGeneratedQuestion,
} from "../messages.js";

import { KnowledgeTaskError } from "./errors.js";
import { givenIds, resolveGivenId } from "./ids.js";
import {
  GENERATE_SYSTEM_PROMPT,
  OFF_BASE_SYSTEM_PROMPT,
  buildGenerateUserMessage,
  buildOffBaseUserMessage,
} from "./prompts.js";
import {
  KNOWLEDGE_TASK_PURPOSES,
  UsageMeter,
  runStructuredTask,
  type KnowledgeTaskOutcome,
} from "./runner.js";

/** Items one call is asked about, at most. */
export const GENERATE_GROUP_MAX_ITEMS = 10;

/**
 * Questions one call is asked for, at most. Every model call has the request
 * timeout of the process (`LLM_REQUEST_TIMEOUT_MS`, 30 seconds by default),
 * and thirty questions with the ids of their items can pass it on a slow
 * model: fifteen stay well within it. Items that ask for more make a smaller
 * group, so what a call has to write is bounded however much each item asks
 * for, and stays well under `GENERATE_MAX_TOKENS`.
 */
export const GENERATE_GROUP_MAX_QUESTIONS = 15;

/** Questions of published items read from the copy to show what the base covers. */
export const GENERATE_COVERED_FROM_COPY = 60;

/**
 * Output tokens of one call about items. Fifteen short questions, each with
 * the id of its item and the JSON around it, are about a quarter of it; it
 * stays under the 4,096 output tokens some models stop at.
 */
export const GENERATE_MAX_TOKENS = 4000;

/** Output tokens of the call about what the base does not answer: thirty short questions at most. */
export const OFF_BASE_MAX_TOKENS = 3000;

/** The JSON Schema the model is asked to answer in, for the questions of a group of items. */
export const GENERATE_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      maxItems: GENERATE_GROUP_MAX_QUESTIONS,
      items: {
        type: "object",
        properties: {
          item_id: { type: "string" },
          text: { type: "string", minLength: 1, maxLength: KNOWLEDGE_QUESTION_MAX_LENGTH },
        },
        required: ["item_id", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
};

/** The JSON Schema the model is asked to answer in, for the questions the base does not answer. */
export const OFF_BASE_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      maxItems: KNOWLEDGE_GENERATE_OFF_BASE_WANT_MAX,
      items: { type: "string", minLength: 1, maxLength: KNOWLEDGE_QUESTION_MAX_LENGTH },
    },
  },
  required: ["questions"],
  additionalProperties: false,
};

// The shape only. What is kept of a well-formed answer is decided after the
// call, one question at a time: a question that cannot be kept is left out
// and counted, and the model is not asked again for it.
const generateAnswerSchema = z.object({
  questions: z.array(z.object({ item_id: z.string(), text: z.string() })),
});

const offBaseAnswerSchema = z.object({ questions: z.array(z.string()) });

/** What the task needs: the model, and the search copy to read and to search. */
export interface GenerateQuestionsDeps {
  /** The gateway of the tasks, made once for the process. */
  gateway: LLMGateway;
  /** The retriever the search uses: same embedder, same tables. */
  retriever: Retriever;
  store: Pick<FaqItemReader, "readQuestions">;
  /** The minimum score of a match in the search of the platform (`RAG_MIN_SCORE`). */
  minScore: number;
}

/** A question as two of them are compared: trimmed, one space between words, in lower case. */
export function normalizeQuestion(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The items of a request, each once. The contract does not refuse an
 * `item_id` that comes twice: the first occurrence is the item and the later
 * ones are ignored. Two ids that differ only in the case of their letters
 * are the same UUID.
 */
export function distinctItems(
  items: readonly AiGenerateQuestionsItem[],
): AiGenerateQuestionsItem[] {
  const seen = new Set<string>();
  const distinct: AiGenerateQuestionsItem[] = [];
  for (const item of items) {
    const key = item.item_id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    distinct.push(item);
  }
  return distinct;
}

/** The items in the groups the model is asked about, in the order of the request. */
function groupsOf(items: readonly AiGenerateQuestionsItem[]): AiGenerateQuestionsItem[][] {
  const groups: AiGenerateQuestionsItem[][] = [];
  let group: AiGenerateQuestionsItem[] = [];
  let asked = 0;
  for (const item of items) {
    const full =
      group.length === GENERATE_GROUP_MAX_ITEMS || asked + item.want > GENERATE_GROUP_MAX_QUESTIONS;
    if (full && group.length > 0) {
      groups.push(group);
      group = [];
      asked = 0;
    }
    group.push(item);
    asked += item.want;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** The questions of one request as they are kept: none twice, none that already exists. */
class QuestionSelection {
  readonly questions: AiGeneratedQuestion[] = [];
  /** Questions the model wrote that were left out. */
  dropped = 0;
  /** What a new question cannot repeat, as `normalizeQuestion` writes it. */
  private readonly taken: Set<string>;

  constructor(payload: AiGenerateQuestionsPayload) {
    // Every list of the request counts, the ones of an ignored occurrence of
    // an item included: they are questions the request says exist.
    const existing = [
      ...payload.items.flatMap((item) => item.existing),
      ...payload.off_base.existing,
    ];
    this.taken = new Set(existing.map(normalizeQuestion));
  }

  /** The question as a result carries it, or nothing: out of its limits, or a repeat. */
  usable(written: string): string | null {
    const text = written.trim();
    if (text.length < 1 || text.length > KNOWLEDGE_QUESTION_MAX_LENGTH) return null;
    return this.taken.has(normalizeQuestion(text)) ? null : text;
  }

  keep(text: string, itemId: string | null): void {
    this.taken.add(normalizeQuestion(text));
    this.questions.push({ text, item_id: itemId });
  }

  drop(): void {
    this.dropped += 1;
  }
}

/** Keeps what can be kept of what the model wrote for a group of items. */
function keepForItems(
  selection: QuestionSelection,
  group: readonly AiGenerateQuestionsItem[],
  written: ReadonlyArray<{ item_id: string; text: string }>,
): void {
  const groupIds = givenIds(group.map((item) => item.item_id));
  const room = new Map(group.map((item) => [item.item_id, item.want]));
  // What each item asks already: a test question that only repeats it tests nothing.
  const own = new Map(group.map((item) => [item.item_id, normalizeQuestion(item.question)]));
  for (const question of written) {
    const itemId = resolveGivenId(groupIds, question.item_id);
    const text = selection.usable(question.text);
    const left = itemId === undefined ? 0 : (room.get(itemId) ?? 0);
    if (itemId === undefined || text === null || left <= 0) {
      selection.drop();
      continue;
    }
    if (normalizeQuestion(text) === own.get(itemId)) {
      selection.drop();
      continue;
    }
    room.set(itemId, left - 1);
    selection.keep(text, itemId);
  }
}

/** The questions the base covers, each once: the ones of the request, then the ones of the copy. */
function coveredQuestions(
  items: readonly AiGenerateQuestionsItem[],
  published: readonly string[],
): string[] {
  const seen = new Set<string>();
  const covered: string[] = [];
  for (const question of [...items.map((item) => item.question), ...published]) {
    const key = normalizeQuestion(question);
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    covered.push(question);
  }
  return covered;
}

export async function generateQuestions(
  deps: GenerateQuestionsDeps,
  organizationId: string,
  payload: AiGenerateQuestionsPayload,
): Promise<KnowledgeTaskOutcome<AiGenerateQuestionsResult>> {
  const items = distinctItems(payload.items);
  const offBase = payload.off_base;
  const meter = new UsageMeter();

  // Read before any model is called: a copy that cannot be read costs nothing.
  let published: string[] = [];
  if (offBase.want > 0) {
    try {
      published = await deps.store.readQuestions(organizationId, GENERATE_COVERED_FROM_COPY);
    } catch (err) {
      throw new KnowledgeTaskError("store_failed", { usage: meter.usage(), cause: err });
    }
  }

  const selection = new QuestionSelection(payload);

  for (const group of groupsOf(items)) {
    const { value: written } = await runStructuredTask(
      deps.gateway,
      {
        purpose: KNOWLEDGE_TASK_PURPOSES.generate,
        organizationId,
        system: GENERATE_SYSTEM_PROMPT,
        user: buildGenerateUserMessage({ locale: payload.locale, items: group }),
        responseSchema: GENERATE_RESPONSE_SCHEMA,
        maxTokens: GENERATE_MAX_TOKENS,
        answerSchema: generateAnswerSchema,
        accept: (answer) => answer.questions,
      },
      meter,
    );
    keepForItems(selection, group, written);
  }

  if (offBase.want > 0) {
    const { value: written } = await runStructuredTask(
      deps.gateway,
      {
        purpose: KNOWLEDGE_TASK_PURPOSES.generate,
        organizationId,
        system: OFF_BASE_SYSTEM_PROMPT,
        user: buildOffBaseUserMessage({
          locale: payload.locale,
          want: offBase.want,
          covered: coveredQuestions(items, published),
          existing: offBase.existing,
        }),
        responseSchema: OFF_BASE_RESPONSE_SCHEMA,
        maxTokens: OFF_BASE_MAX_TOKENS,
        answerSchema: offBaseAnswerSchema,
        accept: (answer) => answer.questions,
      },
      meter,
    );

    let kept = 0;
    for (const question of written) {
      const text = selection.usable(question);
      // The cheap reasons first: a question that is left out anyway is not searched.
      if (text === null || kept >= offBase.want) {
        selection.drop();
        continue;
      }
      let found: RetrievedChunk[];
      try {
        found = await deps.retriever.retrieve({
          query: text,
          organizationId,
          source: FAQ_SOURCE,
          topK: 1,
          minScore: deps.minScore,
        });
      } catch (err) {
        // As in the search for similar items: the retriever embeds and then
        // searches, and does not say which of the two failed.
        throw new KnowledgeTaskError("embedding_failed", { usage: meter.usage(), cause: err });
      }
      if (found.length > 0) {
        selection.drop();
        continue;
      }
      selection.keep(text, null);
      kept += 1;
    }
  }

  const usage = meter.usage();
  return {
    result: { questions: selection.questions, dropped: selection.dropped },
    ...(usage === undefined ? {} : { usage }),
    calls: meter.calls,
  };
}
