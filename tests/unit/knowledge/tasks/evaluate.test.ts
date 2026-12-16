import { describe, expect, it, vi } from "vitest";

import type {
  LLMGateway,
  LLMRequestOptions,
  LLMResponse,
} from "../../../../src/integration/llm-gateway.js";
import { itemContent } from "../../../../src/knowledge/indexer.js";
import {
  aiEvaluatePayloadSchema,
  aiEvaluateResultEntrySchema,
  aiEvaluateResultSchema,
  knowledgeUsageSchema,
  type AiEvaluateChange,
  type AiEvaluatePayload,
  type AiEvaluateQuestion,
  type AiEvaluateResult,
} from "../../../../src/knowledge/messages.js";
import { KnowledgeTaskError } from "../../../../src/knowledge/tasks/errors.js";
import {
  EVALUATE_ANSWER_MAX_TOKENS,
  EVALUATE_GATEWAYS_MAX,
  EVALUATE_JUDGE_MAX_TOKENS,
  EVALUATE_JUDGE_RESPONSE_SCHEMA,
  createEvaluator,
  type EvaluateDeps,
} from "../../../../src/knowledge/tasks/evaluate.js";
import {
  EVALUATE_JUDGE_SYSTEM_PROMPT,
  FORMAT_REMINDER,
} from "../../../../src/knowledge/tasks/prompts.js";

import {
  ITEM_A,
  ITEM_B,
  ITEM_C,
  ORG,
  UNKNOWN_ITEM,
  blocks,
  makeVectorCopy,
  queryVector,
  response,
  scored,
} from "./helpers.js";

// Invented content: no organization, customer or person is real.
const INSTRUCTIONS = "You are the assistant of the clinic. MARKER-INSTRUCTIONS";
const VERSION = "44444444-4444-4444-8444-444444444444";

/** The model that answers when the request names none, and the model that judges. */
const DEFAULT_MODEL = "openai/gpt-4o-mini";
const JUDGE_MODEL = "openai/gpt-4o";

/** The test questions, each with a direction of its own. */
const Q = {
  hours: "when do you open?",
  parking: "where do i park?",
  gift: "do you sell gift cards?",
  medication: "can i take my medication before the exam?",
};

const HOURS = {
  item_id: ITEM_A,
  question: "What are the opening hours?",
  answer: "Monday to Friday, from nine to six.",
};
const PARKING = {
  item_id: ITEM_B,
  question: "Where can I park?",
  answer: "There is a garage next door.",
};
const MEDICATION = {
  item_id: ITEM_C,
  question: "Can I take medication before an exam?",
  answer: "A person of the clinic answers that.",
};

/** The first lines of the knowledge block, as an execution writes them. */
const BLOCK_HEADER =
  "Knowledge base excerpts retrieved for the customer's message, most relevant first. " +
  "Use them as the source for facts.";

/**
 * The copy most tests search. Against the four questions, in order:
 *  - the hours: 0.9, 0.1, 0, 0.2
 *  - the parking: 0.2, 0.8, 0.3, 0
 *  - the medication, sensitive: 0.3, 0, 0.1, 0.85
 * With the minimum score of 0.5: the first question finds the hours, the
 * second the parking, the third nothing (0.3 at best) and the fourth the
 * sensitive item.
 */
function base() {
  const copy = makeVectorCopy();
  Object.values(Q).forEach((text, n) => copy.vector(text, queryVector(n)));
  copy.publish({ ...HOURS, vector: scored(0.9, 0.1, 0, 0.2) });
  copy.publish({ ...PARKING, vector: scored(0.2, 0.8, 0.3, 0) });
  copy.publish({ ...MEDICATION, sensitive: true, vector: scored(0.3, 0, 0.1, 0.85) });
  return copy;
}

type Scripted = string | null | Error;

interface ModelScript {
  /** What the agent answers to a question, by its text. Unlisted: a plain answer that names it. */
  answers?: Record<string, Scripted>;
  /** What the judge answers about an answer, by its text: one content per call. Unlisted: it passes. */
  verdicts?: Record<string, Scripted[]>;
  /** How long the answer to a question takes, in milliseconds. */
  delays?: Record<string, number>;
  /** The model a response names, by the model the gateway was asked for. */
  names?: Record<string, string>;
}

const verdict = (passed: boolean, reason: string): string => JSON.stringify({ passed, reason });
const PASS_REASON = "The answer gives the same facts as the reference.";
const answerTo = (question: string): string => `The answer to: ${question}`;

const ANSWER_PURPOSE = "knowledge:evaluate:answer";
const JUDGE_PURPOSE = "knowledge:evaluate:judge";

/**
 * The models of a test: a gateway for each model asked for, which answers by
 * what the call is for and what it is about, never by its order. A response
 * names the model after the provider prefix, as a provider does.
 */
function makeModels(script: ModelScript = {}) {
  const calls: Array<{ model: string | undefined; options: LLMRequestOptions }> = [];
  const verdicts = new Map(
    Object.entries(script.verdicts ?? {}).map(([answer, contents]) => [answer, [...contents]]),
  );
  let inFlight = 0;
  let peak = 0;

  const named = (model: string | undefined): string =>
    model === undefined
      ? "gpt-4o-mini"
      : (script.names?.[model] ?? model.slice(model.lastIndexOf("/") + 1));
  const reply = (model: string | undefined, scripted: Scripted): LLMResponse => {
    if (scripted instanceof Error) throw scripted;
    return response(scripted, { model: named(model) });
  };

  const gatewayFor = vi.fn(
    (model: string | undefined): LLMGateway => ({
      async complete(options) {
        calls.push({ model, options });
        const user = options.messages[1]?.content ?? "";
        if (options.meta?.purpose === ANSWER_PURPOSE) {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          try {
            const delay = script.delays?.[user];
            if (delay !== undefined) await new Promise((resolve) => setTimeout(resolve, delay));
            const answers = script.answers ?? {};
            return reply(model, user in answers ? (answers[user] ?? null) : answerTo(user));
          } finally {
            inFlight -= 1;
          }
        }
        if (options.meta?.purpose === JUDGE_PURPOSE) {
          const answer = blocks(user, "answer")[0] ?? "";
          const scripted = verdicts.get(answer)?.shift();
          return reply(model, scripted === undefined ? verdict(true, PASS_REASON) : scripted);
        }
        throw new Error("the models of the test were called for something else");
      },
    }),
  );

  const of = (purpose: string) => calls.filter((call) => call.options.meta?.purpose === purpose);
  return {
    gatewayFor,
    calls,
    answerCalls: () => of(ANSWER_PURPOSE),
    judgeCalls: () => of(JUDGE_PURPOSE),
    /** The most answers that were being written at the same time. */
    peak: () => peak,
  };
}

function setup(
  script: ModelScript = {},
  over: Partial<EvaluateDeps> = {},
  copy: ReturnType<typeof makeVectorCopy> = base(),
) {
  const models = makeModels(script);
  const deps: EvaluateDeps = {
    embedder: copy.embedder,
    vectorStore: copy.vectorStore,
    chunker: copy.chunker,
    gatewayFor: models.gatewayFor,
    judgeModel: JUDGE_MODEL,
    defaultModel: DEFAULT_MODEL,
    defaults: { topK: 5, minScore: 0.5 },
    parallelism: 1,
    ...over,
  };
  return { copy, models, deps, evaluate: createEvaluator(deps) };
}

/** The id of the n-th test question: the right shape for a UUID and nothing else. */
const qid = (n: number): string => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;

/** A test question that expects an answer. */
function asks(n: number, text: string, over: Partial<AiEvaluateQuestion> = {}): AiEvaluateQuestion {
  return {
    question_id: qid(n),
    text,
    expect: "answer",
    reference: "The reference answer. MARKER-REFERENCE",
    item_id: null,
    ...over,
  };
}

/** A test question that expects the conversation to go to a person. */
function handsOff(
  n: number,
  text: string,
  over: Partial<AiEvaluateQuestion> = {},
): AiEvaluateQuestion {
  return { question_id: qid(n), text, expect: "handoff", reference: null, item_id: null, ...over };
}

/** A round the contract accepts: a fixture that it refuses fails the test that wrote it. */
function round(
  questions: AiEvaluateQuestion[],
  over: Record<string, unknown> = {},
): AiEvaluatePayload {
  return aiEvaluatePayloadSchema.parse({
    mode: "full",
    locale: "pt-BR",
    agent_config: { system_prompt: INSTRUCTIONS },
    questions,
    ...over,
  });
}

function change(over: Partial<AiEvaluateChange> = {}): AiEvaluateChange {
  return {
    item_id: ITEM_A,
    version_id: VERSION,
    question: HOURS.question,
    answer: "Monday to Saturday, from nine to six.",
    keywords: [],
    category: null,
    sensitive: false,
    ...over,
  };
}

/** The result, after checking that the contract accepts it and each of its entries. */
function accepted(result: AiEvaluateResult): AiEvaluateResult {
  expect(aiEvaluateResultSchema.safeParse(result).success).toBe(true);
  for (const entry of result.results) {
    expect(aiEvaluateResultEntrySchema.safeParse(entry).success).toBe(true);
  }
  return result;
}

async function failure(run: Promise<unknown>): Promise<KnowledgeTaskError> {
  const error = await run.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(KnowledgeTaskError);
  return error as KnowledgeTaskError;
}

/** What `response()` uses, priced for the model that answers (gpt-4o-mini) and for the judge (gpt-4o). */
const ANSWER_COST = 231;
const JUDGE_COST = 3850;
const usageOf = (answers: number, judgements: number, model = DEFAULT_MODEL) => ({
  input_tokens: 1200 * (answers + judgements),
  output_tokens: 85 * (answers + judgements),
  cost_usd_micros: ANSWER_COST * answers + JUDGE_COST * judgements,
  model,
});

const near = (value: number) => expect.closeTo(value, 9) as unknown as number;

describe("ai.evaluate: a question the search finds excerpts for", () => {
  it("expecting an answer: the agent answers, the judge judges, and the entry carries both", async () => {
    const { evaluate, models } = setup();

    const outcome = await evaluate(
      ORG,
      round([asks(1, Q.hours, { reference: "Monday to Friday, nine to six.", item_id: ITEM_A })]),
    );

    expect(accepted(outcome.result)).toEqual({
      profile: null,
      answer_model: DEFAULT_MODEL,
      judge_model: JUDGE_MODEL,
      results: [
        {
          question_id: qid(1),
          evaluated: true,
          outcome: "answered",
          handoff_cause: null,
          passed: true,
          judged: true,
          reason: PASS_REASON,
          answer: answerTo(Q.hours),
          retrieved_item_ids: [ITEM_A],
          reference_retrieved: true,
          best_score: near(0.9),
        },
      ],
    });
    // One answer call, then one judge call.
    expect(models.calls.map((call) => call.options.meta?.purpose)).toEqual([
      ANSWER_PURPOSE,
      JUDGE_PURPOSE,
    ]);
    expect(outcome.usage).toEqual(usageOf(1, 1));
    expect(knowledgeUsageSchema.safeParse(outcome.usage).success).toBe(true);
    expect(outcome.calls).toBe(2);
  });

  it("the answer call: the instructions of the agent, then the knowledge block, and the question", async () => {
    const { evaluate, models } = setup();

    await evaluate(ORG, round([asks(1, Q.hours)]));

    const { model, options } = models.answerCalls()[0]!;
    // The model of the process: the request names none.
    expect(model).toBeUndefined();
    expect(options).toEqual({
      messages: [
        {
          role: "system",
          // As the execution handler composes them: a blank line between the two.
          content:
            `${INSTRUCTIONS}\n\n${BLOCK_HEADER}\n\n` +
            `[1] ${HOURS.question}\n${HOURS.question}\n${HOURS.answer}`,
        },
        { role: "user", content: Q.hours },
      ],
      temperature: 0,
      maxTokens: EVALUATE_ANSWER_MAX_TOKENS,
      meta: { organizationId: ORG, purpose: ANSWER_PURPOSE },
    });
    // No tools, and no answer format: it is the agent that answers a customer.
    expect(options).not.toHaveProperty("tools");
    expect(options).not.toHaveProperty("responseSchema");
    expect(EVALUATE_ANSWER_MAX_TOKENS).toBe(800);
  });

  it("the judge call: fixed system text, and the locale, the question, the reference and the answer in blocks", async () => {
    const { evaluate, models } = setup();

    await evaluate(
      ORG,
      round([asks(1, Q.hours, { reference: "Monday to Friday, nine to six." })], {
        locale: "fr-CA",
      }),
    );

    const { model, options } = models.judgeCalls()[0]!;
    expect(model).toBe(JUDGE_MODEL);
    expect(options.messages).toHaveLength(2);
    expect(options.messages[0]).toEqual({ role: "system", content: EVALUATE_JUDGE_SYSTEM_PROMPT });
    const user = options.messages[1]!.content;
    expect(user).toBe(
      [
        "<locale>\nfr-CA\n</locale>",
        `<question>\n${Q.hours}\n</question>`,
        "<reference>\nMonday to Friday, nine to six.\n</reference>",
        `<answer>\n${answerTo(Q.hours)}\n</answer>`,
      ].join("\n\n"),
    );
    expect(options.responseSchema).toBe(EVALUATE_JUDGE_RESPONSE_SCHEMA);
    expect(options.temperature).toBe(0);
    expect(options.maxTokens).toBe(EVALUATE_JUDGE_MAX_TOKENS);
    expect(options.meta).toEqual({ organizationId: ORG, purpose: JUDGE_PURPOSE });
    // Nothing of the request, and nothing of the agent, is in the system prompt of the judge.
    expect(options.messages[0]!.content).not.toContain("MARKER-");
    expect(user).not.toContain(INSTRUCTIONS);
  });

  it("asks the judge for this answer shape", () => {
    expect(EVALUATE_JUDGE_RESPONSE_SCHEMA).toEqual({
      type: "object",
      properties: {
        passed: { type: "boolean" },
        reason: { type: "string", minLength: 1, maxLength: 300 },
      },
      required: ["passed", "reason"],
      additionalProperties: false,
    });
    expect(EVALUATE_JUDGE_MAX_TOKENS).toBe(300);
  });

  it("the judge says it does not pass: the entry says so, with its sentence", async () => {
    const { evaluate } = setup({
      verdicts: { [answerTo(Q.hours)]: [verdict(false, "The answer gives another hour.")] },
    });

    const outcome = await evaluate(ORG, round([asks(1, Q.hours)]));

    expect(accepted(outcome.result).results[0]).toMatchObject({
      outcome: "answered",
      passed: false,
      judged: true,
      reason: "The answer gives another hour.",
      answer: answerTo(Q.hours),
    });
  });

  it("expecting a handoff: it does not pass, and the answer is not generated", async () => {
    const { evaluate, models } = setup();

    const outcome = await evaluate(ORG, round([handsOff(1, Q.hours, { item_id: ITEM_A })]));

    expect(accepted(outcome.result)).toEqual({
      profile: null,
      answer_model: DEFAULT_MODEL,
      judge_model: null,
      results: [
        {
          question_id: qid(1),
          evaluated: true,
          outcome: "answered",
          handoff_cause: null,
          passed: false,
          judged: false,
          reason: null,
          answer: null,
          retrieved_item_ids: [ITEM_A],
          reference_retrieved: true,
          best_score: near(0.9),
        },
      ],
    });
    expect(models.calls).toHaveLength(0);
    expect(models.gatewayFor).not.toHaveBeenCalled();
    expect(outcome).not.toHaveProperty("usage");
    expect(outcome.calls).toBe(0);
  });

  it.each([
    ["no content at all", null],
    ["an empty text", ""],
    ["only spaces", "  \n "],
  ])(
    "an empty answer (%s): answered, it does not pass and is not judged",
    async (_label, empty) => {
      const { evaluate, models } = setup({ answers: { [Q.hours]: empty } });

      const outcome = await evaluate(ORG, round([asks(1, Q.hours)]));

      expect(accepted(outcome.result).results[0]).toMatchObject({
        evaluated: true,
        outcome: "answered",
        handoff_cause: null,
        passed: false,
        judged: false,
        reason: null,
        answer: null,
      });
      expect(outcome.result.judge_model).toBeNull();
      expect(models.judgeCalls()).toHaveLength(0);
      // The call that wrote nothing was paid for.
      expect(outcome.usage).toEqual(usageOf(1, 0));
      expect(outcome.calls).toBe(1);
    },
  );

  it("the entry carries the answer trimmed and cut to 2000 characters, and the judge reads what it carries", async () => {
    const long = `  ${"a".repeat(2500)}  `;
    const { evaluate, models } = setup({ answers: { [Q.hours]: long } });

    const outcome = await evaluate(ORG, round([asks(1, Q.hours)]));

    const entry = accepted(outcome.result).results[0]!;
    expect(entry.answer).toBe("a".repeat(2000));
    expect(blocks(models.judgeCalls()[0]!.options.messages[1]!.content, "answer")).toEqual([
      "a".repeat(2000),
    ]);
  });

  it("the sentence of the judge is trimmed and cut to 300 characters", async () => {
    const { evaluate } = setup({
      verdicts: { [answerTo(Q.hours)]: [verdict(true, `  ${"r".repeat(400)}  `)] },
    });

    const outcome = await evaluate(ORG, round([asks(1, Q.hours)]));

    expect(accepted(outcome.result).results[0]!.reason).toBe("r".repeat(300));
  });
});

describe("ai.evaluate: a question that ends with a person", () => {
  it.each([
    ["found nothing at the minimum score", "answer", Q.gift, "no_match", [], 0.3, false],
    ["found nothing at the minimum score", "handoff", Q.gift, "no_match", [], 0.3, true],
    ["found a sensitive item", "answer", Q.medication, "sensitive", [ITEM_C], 0.85, false],
    ["found a sensitive item", "handoff", Q.medication, "sensitive", [ITEM_C], 0.85, true],
  ] as const)(
    "the search %s, expecting %s: handoff, and no model is called",
    async (_label, expected, text, cause, retrieved, best, passed) => {
      const { evaluate, models } = setup();
      const question = expected === "answer" ? asks(1, text) : handsOff(1, text);

      const outcome = await evaluate(ORG, round([question]));

      expect(accepted(outcome.result)).toEqual({
        profile: null,
        // The model that would answer is named even when nothing needed an answer.
        answer_model: DEFAULT_MODEL,
        judge_model: null,
        results: [
          {
            question_id: qid(1),
            evaluated: true,
            outcome: "handoff",
            handoff_cause: cause,
            passed,
            judged: false,
            reason: null,
            answer: null,
            retrieved_item_ids: retrieved,
            reference_retrieved: null,
            best_score: near(best),
          },
        ],
      });
      expect(models.calls).toHaveLength(0);
      expect(models.gatewayFor).not.toHaveBeenCalled();
      // A round that called no model has no usage.
      expect(outcome).not.toHaveProperty("usage");
      expect(outcome.calls).toBe(0);
    },
  );

  it("a sensitive item under the minimum score is not a match: the question is answered", async () => {
    const { evaluate } = setup();

    // The medication item scores 0.3 for this question, under 0.5.
    const outcome = await evaluate(ORG, round([asks(1, Q.hours)]));

    expect(outcome.result.results[0]).toMatchObject({
      outcome: "answered",
      retrieved_item_ids: [ITEM_A],
    });
  });

  it("one sensitive item among the matches is enough: no excerpt is used, the others included", async () => {
    const { evaluate, models } = setup({}, { defaults: { topK: 5, minScore: 0.25 } });

    // With a minimum of 0.25 the hours (0.9) and the medication (0.3) both match.
    const outcome = await evaluate(ORG, round([asks(1, Q.hours, { item_id: ITEM_A })]));

    expect(accepted(outcome.result).results[0]).toMatchObject({
      outcome: "handoff",
      handoff_cause: "sensitive",
      passed: false,
      retrieved_item_ids: [ITEM_A, ITEM_C],
      reference_retrieved: true,
    });
    expect(models.calls).toHaveLength(0);
  });

  it("a search of an empty copy saw nothing: no item, and no best score", async () => {
    const copy = makeVectorCopy();
    copy.vector(Q.hours, queryVector(0));
    const { evaluate } = setup({}, {}, copy);

    const outcome = await evaluate(ORG, round([asks(1, Q.hours, { item_id: ITEM_A })]));

    expect(accepted(outcome.result).results[0]).toMatchObject({
      outcome: "handoff",
      handoff_cause: "no_match",
      retrieved_item_ids: [],
      reference_retrieved: false,
      best_score: null,
    });
  });

  it("a question of spaces has nothing to search with: handoff, and nothing is searched", async () => {
    const { evaluate, copy } = setup();

    const outcome = await evaluate(ORG, round([asks(1, "   ")]));

    expect(accepted(outcome.result).results[0]).toMatchObject({
      evaluated: true,
      outcome: "handoff",
      handoff_cause: "no_match",
      passed: false,
      retrieved_item_ids: [],
      best_score: null,
    });
    expect(copy.embed).not.toHaveBeenCalled();
    expect(copy.similaritySearch).not.toHaveBeenCalled();
  });
});

describe("ai.evaluate: what the search found", () => {
  /** The id of the n-th invented item. */
  const iid = (n: number): string => `${String(n).padStart(8, "0")}-2222-4222-8222-222222222222`;

  it("names the distinct items of the hits, best first, 20 at most", async () => {
    const copy = makeVectorCopy();
    copy.vector(Q.hours, queryVector(0));
    // 25 items, nearer and nearer the query; the nearest one has two chunks.
    for (let n = 1; n <= 25; n++) {
      copy.publish({
        item_id: iid(n),
        question: `Question ${n}?`,
        answer: `Answer ${n}.`,
        vector: scored(0.5 + n / 100),
      });
    }
    copy.publish({
      item_id: iid(25),
      question: "Question 25?",
      answer: "More.",
      vector: scored(0.99),
    });
    const { evaluate } = setup({}, { defaults: { topK: 40, minScore: 0.5 } }, copy);

    const outcome = await evaluate(
      ORG,
      round([
        asks(1, Q.hours, { item_id: iid(6) }),
        // The 21st item of the list: it was found, and it is not among the ones named.
        handsOff(2, Q.hours, { item_id: iid(5) }),
      ]),
    );

    const [first, second] = accepted(outcome.result).results;
    expect(first!.retrieved_item_ids).toEqual(
      Array.from({ length: 20 }, (_unused, index) => iid(25 - index)),
    );
    expect(first!.reference_retrieved).toBe(true);
    expect(first!.best_score).toBeCloseTo(0.99, 9);
    expect(second!.retrieved_item_ids).toHaveLength(20);
    expect(second!.reference_retrieved).toBe(false);
  });

  it("the item of the question is told by its id, however it is written", async () => {
    const { evaluate } = setup();

    const outcome = await evaluate(
      ORG,
      round([
        handsOff(1, Q.hours, { item_id: ITEM_A.toUpperCase() }),
        handsOff(2, Q.hours, { item_id: ITEM_B }),
        handsOff(3, Q.hours),
      ]),
    );

    expect(outcome.result.results.map((entry) => entry.reference_retrieved)).toEqual([
      true,
      false,
      null,
    ]);
  });

  it("the block has the token budget of an execution, and the entry still names every hit", async () => {
    const copy = makeVectorCopy();
    copy.vector(Q.hours, queryVector(0));
    copy.publish({ ...HOURS, vector: scored(0.9) });
    copy.publish({
      ...PARKING,
      // Far over the budget of 100 tokens the profile sets.
      answer: Array.from({ length: 400 }, (_unused, index) => `word${index}`).join(" "),
      vector: scored(0.8),
    });
    const { evaluate, models } = setup({}, {}, copy);

    const outcome = await evaluate(
      ORG,
      round([asks(1, Q.hours)], {
        agent_config: {
          agents: {
            attendant: {
              system_prompt: "You answer questions.",
              tools: [],
              knowledge: { mode: "auto", max_tokens: 100 },
            },
          },
          routing: { default: "attendant" },
        },
      }),
    );

    const system = models.answerCalls()[0]!.options.messages[0]!.content;
    expect(system).toContain(`[1] ${HOURS.question}`);
    expect(system).not.toContain("[2]");
    expect(system).not.toContain("word399");
    expect(outcome.result.results[0]!.retrieved_item_ids).toEqual([ITEM_A, ITEM_B]);
  });
});

describe("ai.evaluate: the profile of the round", () => {
  const profiles = (knowledge: Record<string, unknown>, model?: string) => ({
    system_prompt: "The instructions of the organization. MARKER-ORGANIZATION",
    default_model: "openai/gpt-4o-mini",
    agents: {
      scheduler: { system_prompt: "You book appointments.", tools: ["create-appointment"] },
      attendant: {
        system_prompt: "You answer the questions of the customers of the clinic.",
        ...(model === undefined ? {} : { model }),
        // A tool no process has registered: a round does not look at tools.
        tools: ["a-tool-nothing-registers"],
        knowledge,
      },
    },
    routing: { default: "attendant", scheduling: "scheduler" },
  });

  it("answers with the instructions and the model of the profile, and names both", async () => {
    const { evaluate, models } = setup();

    const outcome = await evaluate(
      ORG,
      round([asks(1, Q.hours)], {
        // A profile in tool mode, for one intent only: a round consults all the same.
        agent_config: profiles({ mode: "tool", intents: ["complaint"] }, "gemini/gemini-2.0-flash"),
      }),
    );

    expect(accepted(outcome.result)).toMatchObject({
      profile: "attendant",
      answer_model: "gemini/gemini-2.0-flash",
      judge_model: JUDGE_MODEL,
    });
    expect(outcome.result.results[0]).toMatchObject({ outcome: "answered", judged: true });
    const answer = models.answerCalls()[0]!;
    expect(answer.model).toBe("gemini/gemini-2.0-flash");
    expect(answer.options.messages[0]!.content).toBe(
      "You answer the questions of the customers of the clinic.\n\n" +
        `${BLOCK_HEADER}\n\n[1] ${HOURS.question}\n${HOURS.question}\n${HOURS.answer}`,
    );
    expect(answer.options.messages[0]!.content).not.toContain("MARKER-ORGANIZATION");
    // 1200 and 85 tokens of gemini-2.0-flash cost 154 micros; the judge is gpt-4o.
    expect(outcome.usage).toEqual({
      input_tokens: 2400,
      output_tokens: 170,
      cost_usd_micros: 154 + JUDGE_COST,
      model: "gemini/gemini-2.0-flash",
    });
  });

  it("a profile with no model answers with the default_model of the organization", async () => {
    const { evaluate, models } = setup();

    const outcome = await evaluate(
      ORG,
      round([asks(1, Q.hours)], {
        agent_config: { ...profiles({ mode: "auto" }), default_model: "openai/gpt-4o" },
      }),
    );

    expect(outcome.result.answer_model).toBe("openai/gpt-4o");
    expect(models.answerCalls()[0]!.model).toBe("openai/gpt-4o");
    expect(outcome.usage).toEqual({
      input_tokens: 2400,
      output_tokens: 170,
      cost_usd_micros: JUDGE_COST * 2,
      model: "openai/gpt-4o",
    });
  });

  it("searches with the minimum score of the profile", async () => {
    const { evaluate, models } = setup();

    // 0.9 is under the 0.95 the profile asks for.
    const outcome = await evaluate(
      ORG,
      round([asks(1, Q.hours)], { agent_config: profiles({ mode: "auto", min_score: 0.95 }) }),
    );

    expect(accepted(outcome.result).results[0]).toMatchObject({
      outcome: "handoff",
      handoff_cause: "no_match",
      retrieved_item_ids: [],
      best_score: near(0.9),
    });
    expect(models.calls).toHaveLength(0);
  });

  it("searches with the top_k of the profile, and on_no_match changes nothing", async () => {
    const { evaluate, copy } = setup();

    const outcome = await evaluate(
      ORG,
      round([handsOff(1, Q.gift)], {
        // With a minimum of 0.05 the question finds the parking (0.3) and the
        // medication (0.1): the profile keeps the best one only.
        agent_config: profiles({ mode: "auto", top_k: 1, min_score: 0.05, on_no_match: "answer" }),
      }),
    );

    expect(copy.similaritySearch.mock.calls[0]?.[0].topK).toBe(1);
    expect(outcome.result.results[0]).toMatchObject({
      outcome: "answered",
      passed: false,
      retrieved_item_ids: [ITEM_B],
    });
  });

  it("with no profile and no default_model the model of the process answers, and is named", async () => {
    const { evaluate, models } = setup({}, { defaultModel: "gemini/gemini-2.0-flash" });

    const outcome = await evaluate(ORG, round([asks(1, Q.hours)]));

    expect(models.answerCalls()[0]!.model).toBeUndefined();
    expect(outcome.result.profile).toBeNull();
    expect(outcome.result.answer_model).toBe("gemini/gemini-2.0-flash");
    expect(outcome.usage?.model).toBe("gemini/gemini-2.0-flash");
  });
});

describe("ai.evaluate: a review round", () => {
  it("evaluates what a change touched and what refers to a changed item, and nothing else", async () => {
    const { evaluate, models, copy } = setup();
    const pending = change();
    // The new text of the hours is as near the first question as the old one.
    copy.vector(itemContent(pending), scored(0.92, 0.1, 0, 0.2));

    const outcome = await evaluate(
      ORG,
      round(
        [
          // Its search finds the changed item: the hit is another one now.
          asks(1, Q.hours),
          // Nothing changed for it.
          asks(2, Q.parking, { item_id: ITEM_B }),
          // Its search finds nothing, before and after: it refers to the changed item.
          asks(3, Q.gift, { item_id: ITEM_A }),
          // Nothing changed for it either, and its item has no change.
          handsOff(4, Q.medication, { item_id: ITEM_C }),
        ],
        { mode: "review", changes: [pending] },
      ),
    );

    const unevaluated = {
      evaluated: false,
      outcome: null,
      handoff_cause: null,
      passed: null,
      judged: false,
      reason: null,
      answer: null,
      reference_retrieved: null,
    };
    expect(accepted(outcome.result).results).toEqual([
      {
        question_id: qid(1),
        evaluated: true,
        outcome: "answered",
        handoff_cause: null,
        passed: true,
        judged: true,
        reason: PASS_REASON,
        answer: answerTo(Q.hours),
        retrieved_item_ids: [ITEM_A],
        reference_retrieved: null,
        best_score: near(0.92),
      },
      // What the search found is still said.
      { question_id: qid(2), ...unevaluated, retrieved_item_ids: [ITEM_B], best_score: near(0.8) },
      {
        question_id: qid(3),
        evaluated: true,
        outcome: "handoff",
        handoff_cause: "no_match",
        passed: false,
        judged: false,
        reason: null,
        answer: null,
        retrieved_item_ids: [],
        reference_retrieved: false,
        best_score: near(0.3),
      },
      { question_id: qid(4), ...unevaluated, retrieved_item_ids: [ITEM_C], best_score: near(0.85) },
    ]);

    // One answer and one judgement in the whole round, for the first question.
    expect(models.calls.map((call) => call.options.meta?.purpose)).toEqual([
      ANSWER_PURPOSE,
      JUDGE_PURPOSE,
    ]);
    // The agent read the pending text, not the published one.
    const system = models.answerCalls()[0]!.options.messages[0]!.content;
    expect(system).toContain("Monday to Saturday");
    expect(system).not.toContain("Monday to Friday");
    expect(outcome.usage).toEqual(usageOf(1, 1));
  });

  it("the vectors of the changes are computed once for the round, before any question", async () => {
    const { evaluate, copy } = setup();
    const first = change();
    const second = change({
      item_id: ITEM_B,
      question: PARKING.question,
      answer: "On the street.",
    });

    await evaluate(
      ORG,
      round([handsOff(1, Q.hours), handsOff(2, Q.parking), handsOff(3, Q.gift)], {
        mode: "review",
        changes: [first, second],
      }),
    );

    expect(copy.embed.mock.calls.map(([texts]) => texts)).toEqual([
      [itemContent(first), itemContent(second)],
      [Q.hours],
      [Q.parking],
      [Q.gift],
    ]);
  });

  it("a change that marks an item sensitive: the question that finds it ends with a person", async () => {
    const { evaluate, models, copy } = setup();
    // The published text again, now marked.
    const pending = change({ answer: HOURS.answer, sensitive: true });
    copy.vector(itemContent(pending), scored(0.9, 0.1, 0, 0.2));

    const outcome = await evaluate(
      ORG,
      round([asks(1, Q.hours, { item_id: ITEM_A })], { mode: "review", changes: [pending] }),
    );

    expect(accepted(outcome.result).results[0]).toMatchObject({
      evaluated: true,
      outcome: "handoff",
      handoff_cause: "sensitive",
      passed: false,
      retrieved_item_ids: [ITEM_A],
      reference_retrieved: true,
    });
    expect(models.calls).toHaveLength(0);
  });

  it("a new item answers a question the base did not answer", async () => {
    const { evaluate, models, copy } = setup();
    const added = change({
      item_id: UNKNOWN_ITEM,
      question: "Do you sell gift cards?",
      answer: "Yes, at the front desk.",
    });
    copy.vector(itemContent(added), scored(0, 0, 0.9, 0));

    const outcome = await evaluate(
      ORG,
      round([asks(1, Q.gift, { item_id: UNKNOWN_ITEM }), asks(2, Q.parking)], {
        mode: "review",
        changes: [added],
      }),
    );

    expect(accepted(outcome.result).results[0]).toMatchObject({
      evaluated: true,
      outcome: "answered",
      judged: true,
      retrieved_item_ids: [UNKNOWN_ITEM],
      reference_retrieved: true,
      best_score: near(0.9),
    });
    expect(outcome.result.results[1]).toMatchObject({ evaluated: false });
    expect(models.answerCalls()[0]!.options.messages[0]!.content).toContain(
      "Yes, at the front desk.",
    );
  });

  it("a full round evaluates every question", async () => {
    const { evaluate } = setup();

    const outcome = await evaluate(
      ORG,
      round([handsOff(1, Q.hours), handsOff(2, Q.parking), handsOff(3, Q.gift)]),
    );

    expect(outcome.result.results.map((entry) => entry.evaluated)).toEqual([true, true, true]);
  });
});

describe("ai.evaluate: the round as a whole", () => {
  /** That many questions that all find the hours, each with a text of its own. */
  function manyQuestions(copy: ReturnType<typeof makeVectorCopy>, count: number) {
    return Array.from({ length: count }, (_unused, index) => {
      const text = `${Q.hours} (${index + 1})`;
      copy.vector(text, queryVector(0));
      return asks(index + 1, text);
    });
  }

  it("one entry for each question, in the order of the request, whatever finishes first", async () => {
    const copy = base();
    const questions = manyQuestions(copy, 7);
    // The earlier a question, the longer its answer takes.
    const delays = Object.fromEntries(
      questions.map((question, index) => [question.text, (questions.length - index) * 3]),
    );
    const { evaluate, models } = setup({ delays }, { parallelism: 4 }, copy);

    const outcome = await evaluate(ORG, round([...questions, handsOff(8, Q.gift)]));

    const { results } = accepted(outcome.result);
    expect(results).toHaveLength(8);
    expect(results.map((entry) => entry.question_id)).toEqual(
      Array.from({ length: 8 }, (_unused, index) => qid(index + 1)),
    );
    // Each entry carries the answer to its own question.
    expect(results.slice(0, 7).map((entry) => entry.answer)).toEqual(
      questions.map((question) => answerTo(question.text)),
    );
    expect(models.answerCalls()).toHaveLength(7);
    expect(outcome.usage).toEqual(usageOf(7, 7));
    expect(outcome.calls).toBe(14);
  });

  it.each([
    [1, 1],
    [3, 3],
    // More than there are questions: one each.
    [16, 6],
  ])(
    "with a parallelism of %i, %i questions at most are answered at the same time",
    async (parallelism, expected) => {
      const copy = base();
      const questions = manyQuestions(copy, 6);
      const delays = Object.fromEntries(questions.map((question) => [question.text, 4]));
      const { evaluate, models } = setup({ delays }, { parallelism }, copy);

      await evaluate(ORG, round(questions));

      expect(models.peak()).toBe(expected);
      expect(models.answerCalls()).toHaveLength(6);
    },
  );

  it.each([
    ["zero", 0],
    ["not a number", Number.NaN],
    ["a fraction under one", 0.4],
  ])("a parallelism that is %s runs one question at a time", async (_label, parallelism) => {
    const copy = base();
    const questions = manyQuestions(copy, 3);
    const delays = Object.fromEntries(questions.map((question) => [question.text, 2]));
    const { evaluate, models } = setup({ delays }, { parallelism }, copy);

    const outcome = await evaluate(ORG, round(questions));

    expect(models.peak()).toBe(1);
    expect(outcome.result.results).toHaveLength(3);
  });

  it("the gateways are made when a call needs them, once for each model, and kept from round to round", async () => {
    const { evaluate, models } = setup();

    // Nothing to answer: no gateway is made.
    await evaluate(ORG, round([handsOff(1, Q.gift)]));
    expect(models.gatewayFor).not.toHaveBeenCalled();

    await evaluate(ORG, round([asks(1, Q.hours), asks(2, Q.parking)]));
    await evaluate(ORG, round([asks(1, Q.hours)]));
    await evaluate(
      ORG,
      round([asks(1, Q.hours)], {
        agent_config: { system_prompt: INSTRUCTIONS, default_model: "gemini/gemini-2.0-flash" },
      }),
    );

    // The model of the process, the judge, and the model one request named.
    expect(models.gatewayFor.mock.calls.map(([model]) => model)).toEqual([
      undefined,
      JUDGE_MODEL,
      "gemini/gemini-2.0-flash",
    ]);
    expect(models.calls).toHaveLength(8);
  });

  it("keeps a bounded number of gateways: the one unused the longest is dropped, and made again", async () => {
    const { evaluate, models } = setup();
    const withModel = (n: number) =>
      round([asks(1, Q.hours)], {
        agent_config: { system_prompt: INSTRUCTIONS, default_model: `openai/model-${n}` },
      });

    // The judge and that many models fill what is kept; one more drops the first.
    for (let n = 1; n <= EVALUATE_GATEWAYS_MAX; n++) await evaluate(ORG, withModel(n));
    await evaluate(ORG, withModel(1));

    const made = models.gatewayFor.mock.calls.map(([model]) => model);
    expect(made.filter((model) => model === "openai/model-1")).toHaveLength(2);
    expect(made.filter((model) => model === "openai/model-2")).toHaveLength(1);
    // The judge is used in every round: it is never the one dropped.
    expect(made.filter((model) => model === JUDGE_MODEL)).toHaveLength(1);
    expect(EVALUATE_GATEWAYS_MAX).toBe(32);
  });
});

describe("ai.evaluate: usage", () => {
  it("adds up every call of the round, answers and judges, and names the model that answers", async () => {
    const { evaluate } = setup();

    const outcome = await evaluate(
      ORG,
      round([asks(1, Q.hours), asks(2, Q.parking), handsOff(3, Q.gift)]),
    );

    // Two answers of gpt-4o-mini and two judgements of gpt-4o. The last call
    // of the round was a judgement, and the usage names the answer model.
    expect(outcome.usage).toEqual({
      input_tokens: 4800,
      output_tokens: 340,
      cost_usd_micros: 2 * 231 + 2 * 3850,
      model: DEFAULT_MODEL,
    });
    expect(outcome.usage?.model).toBe(outcome.result.answer_model);
    expect(outcome.calls).toBe(4);
  });

  it.each([
    [
      "the answer model",
      { agent_config: { system_prompt: INSTRUCTIONS, default_model: "openai/model-of-tomorrow" } },
      {},
      "openai/model-of-tomorrow",
    ],
    ["the judge model", {}, { judgeModel: "openai/judge-of-tomorrow" }, DEFAULT_MODEL],
  ])(
    "the cost is null when the price table does not have %s",
    async (_label, request, deps, model) => {
      const { evaluate } = setup({}, deps);

      const outcome = await evaluate(ORG, round([asks(1, Q.hours)], request));

      expect(outcome.usage).toEqual({
        input_tokens: 2400,
        output_tokens: 170,
        cost_usd_micros: null,
        model,
      });
      expect(knowledgeUsageSchema.safeParse(outcome.usage).success).toBe(true);
    },
  );

  it("a round that called no model has no usage", async () => {
    const { evaluate } = setup();

    const outcome = await evaluate(ORG, round([handsOff(1, Q.gift), asks(2, Q.medication)]));

    expect(outcome).not.toHaveProperty("usage");
    expect(outcome.calls).toBe(0);
    expect(accepted(outcome.result)).toMatchObject({
      answer_model: DEFAULT_MODEL,
      judge_model: null,
    });
  });

  it("the names of the models are within the limit of the contract", async () => {
    const { evaluate } = setup(
      {
        names: { ["j".repeat(150)]: "gpt-4o" },
      },
      { defaultModel: `openai/${"m".repeat(150)}`, judgeModel: "j".repeat(150) },
    );

    const outcome = await evaluate(ORG, round([asks(1, Q.hours)]));

    const { answer_model: answerModel, judge_model: judgeModel } = accepted(outcome.result);
    expect(answerModel).toBe(`openai/${"m".repeat(150)}`.slice(0, 120));
    expect(judgeModel).toBe("j".repeat(120));
    expect(outcome.usage?.model).toBe(answerModel);
    expect(knowledgeUsageSchema.safeParse(outcome.usage).success).toBe(true);
  });
});

describe("ai.evaluate: one failure fails the round", () => {
  const provider = () =>
    Object.assign(new Error("provider echoed: MARKER-PROVIDER-TEXT"), {
      name: "LLMProviderError",
      statusCode: 503,
    });

  /** The first question is answered and judged, the second fails, the third must never start. */
  const three = () => round([asks(1, Q.hours), asks(2, Q.parking), asks(3, Q.gift)]);

  /** No question after the failure was searched, and none got a model call. */
  function nothingAfter(made: ReturnType<typeof setup>): void {
    expect(made.copy.embed.mock.calls.map(([texts]) => texts[0])).not.toContain(Q.gift);
    for (const call of made.models.calls) {
      expect(JSON.stringify(call.options.messages)).not.toContain(Q.gift);
    }
  }

  it("the answer call fails: llm_failed, with what the round had spent, and no later question", async () => {
    const made = setup({ answers: { [Q.parking]: provider() } });

    const error = await failure(made.evaluate(ORG, three()));

    expect(error.code).toBe("llm_failed");
    // The answer and the judgement of the first question.
    expect(error.usage).toEqual(usageOf(1, 1));
    expect(made.models.calls).toHaveLength(3);
    nothingAfter(made);
    // The text of the provider is kept apart, in the cause.
    expect(`${error.message} ${error.stack ?? ""}`).not.toContain("MARKER-");
    expect(error.cause).toMatchObject({ name: "LLMProviderError", statusCode: 503 });
  });

  it("the judge call fails: llm_failed, with the answer it was about to judge", async () => {
    const made = setup({ verdicts: { [answerTo(Q.parking)]: [provider()] } });

    const error = await failure(made.evaluate(ORG, three()));

    expect(error.code).toBe("llm_failed");
    expect(error.usage).toEqual(usageOf(2, 1));
    nothingAfter(made);
  });

  it("the judge answers out of the format twice: llm_invalid_output, and what it wrote is nowhere", async () => {
    const made = setup({
      verdicts: {
        [answerTo(Q.parking)]: [
          "It passes. MARKER-JUDGE-TEXT",
          '{"passed":"yes"} MARKER-JUDGE-TEXT',
        ],
      },
    });

    const error = await failure(made.evaluate(ORG, three()));

    expect(error.code).toBe("llm_invalid_output");
    // Two answers, the judgement of the first and the two of the second.
    expect(error.usage).toEqual(usageOf(2, 3));
    expect(made.models.judgeCalls()).toHaveLength(3);
    // The second call of the judge came after its own answer and the reminder.
    const again = made.models.judgeCalls()[2]!.options.messages;
    expect(again).toHaveLength(4);
    expect(again[3]).toEqual({ role: "user", content: FORMAT_REMINDER });
    nothingAfter(made);
    expect(JSON.stringify({ m: error.message, s: error.stack, c: error.cause })).not.toContain(
      "MARKER-",
    );
  });

  it.each([
    ["text that is not JSON", "It passes."],
    ["a verdict that is not a boolean", JSON.stringify({ passed: "yes", reason: "Fine." })],
    ["no sentence", JSON.stringify({ passed: true })],
    ["a sentence of spaces", verdict(true, "   ")],
  ])(
    "the judge answers out of the format once (%s): it is asked again, and the round goes on",
    async (_label, bad) => {
      const { evaluate, models } = setup({
        verdicts: { [answerTo(Q.hours)]: [bad, verdict(false, "The answer gives another hour.")] },
      });

      const outcome = await evaluate(ORG, round([asks(1, Q.hours)]));

      expect(accepted(outcome.result).results[0]).toMatchObject({
        passed: false,
        judged: true,
        reason: "The answer gives another hour.",
      });
      expect(models.judgeCalls()).toHaveLength(2);
      expect(outcome.usage).toEqual(usageOf(1, 2));
      expect(outcome.calls).toBe(3);
    },
  );

  it("a question cannot be embedded: embedding_failed, with what the round had spent", async () => {
    const made = setup();
    const embed = made.copy.embed.getMockImplementation()!;
    made.copy.embed.mockImplementation(async (texts) => {
      if (texts[0] === Q.parking) throw provider();
      return embed(texts);
    });

    const error = await failure(made.evaluate(ORG, three()));

    expect(error.code).toBe("embedding_failed");
    expect(error.usage).toEqual(usageOf(1, 1));
    expect(made.models.calls).toHaveLength(2);
    nothingAfter(made);
    expect(`${error.message} ${error.stack ?? ""}`).not.toContain("MARKER-");
  });

  it("the copy cannot be searched: store_failed, with what the round had spent", async () => {
    const made = setup();
    const search = made.copy.similaritySearch.getMockImplementation()!;
    let searches = 0;
    made.copy.similaritySearch.mockImplementation(async (opts) => {
      if (++searches === 2) throw new Error("database echoed: MARKER-DATABASE-TEXT");
      return search(opts);
    });

    const error = await failure(made.evaluate(ORG, three()));

    expect(error.code).toBe("store_failed");
    expect(error.usage).toEqual(usageOf(1, 1));
    expect(made.models.calls).toHaveLength(2);
    nothingAfter(made);
    expect(`${error.message} ${error.stack ?? ""}`).not.toContain("MARKER-");
  });

  it("the changes cannot be embedded: embedding_failed before any question, and nothing was spent", async () => {
    const made = setup();
    made.copy.embed.mockRejectedValueOnce(provider());

    const error = await failure(
      made.evaluate(ORG, round([asks(1, Q.hours)], { mode: "review", changes: [change()] })),
    );

    expect(error.code).toBe("embedding_failed");
    expect(error.usage).toBeUndefined();
    expect(made.copy.similaritySearch).not.toHaveBeenCalled();
    expect(made.models.calls).toHaveLength(0);
  });

  it("a gateway cannot be made for the model: llm_failed", async () => {
    const made = setup();
    made.models.gatewayFor.mockImplementationOnce(() => {
      throw new Error("no adapter: MARKER-GATEWAY-TEXT");
    });

    const error = await failure(made.evaluate(ORG, three()));

    expect(error.code).toBe("llm_failed");
    expect(error.usage).toBeUndefined();
    expect(error.message).not.toContain("MARKER-");
  });

  it("nothing partial: the questions already evaluated are not returned", async () => {
    const made = setup({ answers: { [Q.parking]: provider() } });

    const result = await made.evaluate(ORG, three()).catch((e: unknown) => e);

    expect(result).toBeInstanceOf(KnowledgeTaskError);
    expect(result).not.toHaveProperty("result");
  });

  it("questions in flight when it fails make no further model call, and what they spent is counted", async () => {
    const copy = base();
    // Two questions that find the hours: the first fails at once, the second
    // is still being answered then.
    copy.vector("first", queryVector(0));
    copy.vector("second", queryVector(0));
    const made = setup(
      { answers: { first: provider() }, delays: { first: 1, second: 12 } },
      { parallelism: 2 },
      copy,
    );

    const error = await failure(
      made.evaluate(ORG, round([asks(1, "first"), asks(2, "second"), asks(3, Q.parking)])),
    );

    expect(error.code).toBe("llm_failed");
    // The answer of the second question came after the failure: it was paid
    // for and is counted, and it was not sent to the judge.
    expect(error.usage).toEqual(usageOf(1, 0));
    expect(made.models.answerCalls()).toHaveLength(2);
    expect(made.models.judgeCalls()).toHaveLength(0);
    // The third question never started.
    expect(made.copy.embed.mock.calls.map(([texts]) => texts[0])).not.toContain(Q.parking);
  });

  it("an error that is not of a task passes on as it is", async () => {
    const made = setup();
    const bug = new TypeError("a bug");
    vi.spyOn(made.copy.chunker, "chunk").mockImplementation(() => {
      throw bug;
    });

    const error = await made
      .evaluate(ORG, round([asks(1, Q.hours)], { mode: "review", changes: [change()] }))
      .catch((e: unknown) => e);

    expect(error).toBe(bug);
  });
});
