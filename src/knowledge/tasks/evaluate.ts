/**
 * `ai.evaluate` (contract 1.5.0): an evaluation round.
 *
 * A round answers each test question the way the agent of the organization
 * would answer it from the knowledge base alone, and judges the outcome
 * against what the backend says is expected. For one question:
 *  1. The search, made as an execution makes it: `consultKnowledge` itself,
 *     with a policy that consults for every intent, the question as the only
 *     customer turn and the retriever of the round (`./overlay-search.ts`).
 *     So a round has the minimum score, the sensitive rule, the token budget
 *     and the block of an execution.
 *  2. When the search found excerpts and an answer is expected, one model
 *     call: the answer.
 *  3. One more model call: the judge, who compares the answer with the
 *     reference.
 * There are no tools, no memory and no conversation, and nothing is sent to
 * anyone.
 *
 * What happens with a question, by what the consult found:
 *  - nothing at the minimum score: `handoff`, cause `no_match`. It passes
 *    when a handoff was expected. No model is called;
 *  - a hit of a sensitive item: `handoff`, cause `sensitive`. The same;
 *  - excerpts: `answered`. With `expect: "handoff"` it does not pass, and
 *    the answer is not generated. With `expect: "answer"` the answer is
 *    generated and judged; an empty answer does not pass and is not judged.
 *
 * The profile of the round is read from `agent_config`
 * (`./evaluate-profile.ts`).
 *
 * The answer call is the one model call of the knowledge tasks whose system
 * message is not fixed text. It is the instructions of the organization's
 * own agent, followed by the knowledge block, composed as the execution
 * handler composes them: the configuration under evaluation, as in an
 * execution. The user message is the test question. Temperature 0, so that
 * two rounds over the same base do not differ by chance. The judge call is
 * an ordinary structured task: fixed system text, content in blocks.
 *
 * `mode: "full"` evaluates every question against what is published.
 * `mode: "review"` lays the pending changes over what is published, in
 * memory only, and evaluates the questions a change touched: the ones whose
 * search finds another list of hits with the changes, and the ones that
 * refer to a changed item. Every other question gets an entry with
 * `evaluated: false`, which still says what its search found.
 *
 * The questions are evaluated a few at a time. One failure fails the round:
 * a model call that failed after the retries of the gateway, a judge that
 * answered out of the format twice, a search that could not be made. No
 * further question is started and no further model call is made, the calls
 * in flight are waited for, and the round fails with the code of the first
 * failure and what every call had spent. Nothing partial is returned.
 *
 * `usage` adds up every call of the round, answers and judges, each priced
 * by the model that answered it, and names the model that answers.
 *
 * Nothing here logs, and no error made here carries a question, a
 * reference, an answer, an instruction or an excerpt.
 */
import { z } from "zod";

import { appendKnowledgeBlock, consultKnowledge } from "../../agents/profile/knowledge-consult.js";
import type { LLMGateway, LLMResponse } from "../../integration/llm-gateway.js";
import type { Chunker, Embedder, RetrievedChunk, VectorStore } from "../../rag/types.js";
import {
  KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH,
  KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS,
  KNOWLEDGE_EVALUATE_SCORE_MAX,
  type AiEvaluatePayload,
  type AiEvaluateQuestion,
  type AiEvaluateResult,
  type AiEvaluateResultEntry,
  type KnowledgeEvaluateHandoffCause,
  type KnowledgeUsage,
} from "../messages.js";

import { KnowledgeTaskError } from "./errors.js";
import { resolveRoundProfile, type RoundProfile } from "./evaluate-profile.js";
import { OverlaySearch } from "./overlay-search.js";
import { EVALUATE_JUDGE_SYSTEM_PROMPT, buildJudgeUserMessage } from "./prompts.js";
import {
  KNOWLEDGE_TASK_PURPOSES,
  UsageMeter,
  modelName,
  runStructuredTask,
  type KnowledgeTaskOutcome,
} from "./runner.js";
import { itemIdOf } from "./similar.js";

/**
 * Output tokens of one answer. An answer to a customer is a few sentences,
 * and the result carries 2,000 characters of it at most.
 */
export const EVALUATE_ANSWER_MAX_TOKENS = 800;

/** Output tokens of one judgement: a verdict and one short sentence. */
export const EVALUATE_JUDGE_MAX_TOKENS = 300;

/** Gateways a process keeps for the rounds, one per model, the oldest dropped first. */
export const EVALUATE_GATEWAYS_MAX = 32;

/**
 * The intent a round consults with. The policy of a round consults for
 * every intent, so the value decides nothing: a test question is a question.
 */
const ROUND_INTENT = "question";

/** The JSON Schema the judge is asked to answer in. */
export const EVALUATE_JUDGE_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    passed: { type: "boolean" },
    reason: { type: "string", minLength: 1, maxLength: KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH },
  },
  required: ["passed", "reason"],
  additionalProperties: false,
};

// The shape only: the sentence is trimmed and cut when the answer is read.
const judgeAnswerSchema = z.object({ passed: z.boolean(), reason: z.string() });

/** What a round is made over. */
export interface EvaluateDeps {
  /** The embedder of the search and of the index: the vectors compare. */
  embedder: Embedder;
  /** The vector search of the copy. */
  vectorStore: Pick<VectorStore, "similaritySearch">;
  /** The chunker of the index worker, with its defaults: a change is cut as an item is. */
  chunker: Chunker;
  /**
   * A gateway for a model id, as an execution makes one; `undefined` is the
   * default model of the process. A round asks for the model that answers
   * and for the model that judges, and only when it has a call to make.
   */
  gatewayFor: (model: string | undefined) => LLMGateway;
  /** The model that judges (`EVALS_JUDGE_MODEL`), as the gateway is asked for it. */
  judgeModel: string;
  /** The name of the default model of the process, with its provider prefix. */
  defaultModel: string;
  /** The numbers of the search of the process (`RAG_TOP_K_DEFAULT`, `RAG_MIN_SCORE`). */
  defaults: { topK: number; minScore: number };
  /** Questions evaluated at the same time (`KNOWLEDGE_EVALUATION_PARALLELISM`). */
  parallelism: number;
}

/** The round has failed: what was about to start does not start. */
class RoundHalted extends Error {
  constructor() {
    super("evaluation round: halted after a failure");
    this.name = "RoundHalted";
  }
}

/** What the evaluation of one question reads of its round. */
interface Round {
  organizationId: string;
  locale: string;
  profile: RoundProfile;
  defaults: EvaluateDeps["defaults"];
  search: OverlaySearch;
  /** A review round: only what a change touched is evaluated. */
  review: boolean;
  meter: UsageMeter;
  answerGateway: () => LLMGateway;
  judgeGateway: () => LLMGateway;
  /** Throws once the round has failed: no further model call is made. */
  proceed: () => void;
}

/**
 * One gateway per model, made at the first call that needs it and kept. The
 * models come from the requests, so the number kept is bounded: past it, the
 * gateway that went longest without a call is dropped, and made again if its
 * model comes back.
 */
function keptGateways(make: EvaluateDeps["gatewayFor"]): EvaluateDeps["gatewayFor"] {
  // In the order of the last use, the oldest first.
  const kept = new Map<string | undefined, LLMGateway>();
  return (model) => {
    const known = kept.get(model);
    if (known !== undefined) {
      kept.delete(model);
      kept.set(model, known);
      return known;
    }
    if (kept.size >= EVALUATE_GATEWAYS_MAX) {
      for (const oldest of kept.keys()) {
        kept.delete(oldest);
        break;
      }
    }
    const gateway = make(model);
    kept.set(model, gateway);
    return gateway;
  };
}

/** The gateway of a model, or `llm_failed`: a model that cannot be reached cannot be called. */
function gatewayOf(
  gatewayFor: EvaluateDeps["gatewayFor"],
  model: string | undefined,
  meter: UsageMeter,
): LLMGateway {
  try {
    return gatewayFor(model);
  } catch (err) {
    throw new KnowledgeTaskError("llm_failed", { usage: meter.usage(), cause: err });
  }
}

/** A score as the contract carries it: from 0 to 1, or nothing. */
function score(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.min(KNOWLEDGE_EVALUATE_SCORE_MAX, Math.max(0, value));
}

/** The distinct items of the hits, best first, as many as a result can name. */
function itemsOf(hits: readonly RetrievedChunk[]): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const hit of hits) {
    const itemId = itemIdOf(hit);
    if (itemId === null || seen.has(itemId.toLowerCase())) continue;
    seen.add(itemId.toLowerCase());
    items.push(itemId);
  }
  return items.slice(0, KNOWLEDGE_EVALUATE_RETRIEVED_MAX_ITEMS);
}

/**
 * The answer of the agent to a test question, trimmed and cut to what a
 * result carries, or nothing when the model wrote nothing.
 */
async function answerOf(round: Round, block: string, question: string): Promise<string | null> {
  round.proceed();
  const gateway = round.answerGateway();
  let response: LLMResponse;
  try {
    response = await gateway.complete({
      messages: [
        // The configuration under evaluation, as an execution composes it.
        { role: "system", content: appendKnowledgeBlock(round.profile.systemPrompt, block) },
        { role: "user", content: question },
      ],
      temperature: 0,
      maxTokens: EVALUATE_ANSWER_MAX_TOKENS,
      meta: {
        organizationId: round.organizationId,
        purpose: KNOWLEDGE_TASK_PURPOSES.evaluateAnswer,
      },
    });
  } catch (err) {
    throw new KnowledgeTaskError("llm_failed", { usage: round.meter.usage(), cause: err });
  }
  round.meter.add(response);
  const answer = (response.content ?? "").trim();
  return answer === "" ? null : answer.slice(0, KNOWLEDGE_EVALUATE_ANSWER_MAX_LENGTH);
}

/** What the judge says of an answer: the verdict, and one sentence within the limit. */
async function judge(
  round: Round,
  input: { question: string; reference: string; answer: string },
): Promise<{ passed: boolean; reason: string }> {
  round.proceed();
  const { value } = await runStructuredTask(
    round.judgeGateway(),
    {
      purpose: KNOWLEDGE_TASK_PURPOSES.evaluateJudge,
      organizationId: round.organizationId,
      system: EVALUATE_JUDGE_SYSTEM_PROMPT,
      user: buildJudgeUserMessage({ locale: round.locale, ...input }),
      responseSchema: EVALUATE_JUDGE_RESPONSE_SCHEMA,
      maxTokens: EVALUATE_JUDGE_MAX_TOKENS,
      answerSchema: judgeAnswerSchema,
      accept: (verdict) => {
        const reason = verdict.reason.trim().slice(0, KNOWLEDGE_EVALUATE_REASON_MAX_LENGTH);
        // A verdict with no sentence is out of the format: the model is asked again.
        return reason === "" ? null : { passed: verdict.passed, reason };
      },
    },
    round.meter,
  );
  return value;
}

/** What happened with one question. Every entry it returns is one the contract accepts. */
async function evaluateQuestion(
  round: Round,
  question: AiEvaluateQuestion,
): Promise<AiEvaluateResultEntry> {
  const probe = round.search.probe();
  const consult = await consultKnowledge({
    policy: round.profile.knowledge,
    intent: ROUND_INTENT,
    turns: [{ role: "user", content: question.text }],
    organizationId: round.organizationId,
    retriever: probe,
    defaults: round.defaults,
  });
  // The consult says only that the search could not run. The probe kept the code.
  if (consult.status === "unavailable") {
    throw probe.failure ?? new KnowledgeTaskError("store_failed");
  }

  // Nothing was searched for a question with nothing to search with.
  const found = probe.found;
  const retrieved = itemsOf(found?.overlay.hits ?? []);
  const searched = {
    question_id: question.question_id,
    retrieved_item_ids: retrieved,
    best_score: score(found?.overlay.bestScore ?? null),
  };

  const refersToChange = question.item_id !== null && round.search.hasChangeOf(question.item_id);
  if (round.review && !refersToChange && !(found?.changed ?? false)) {
    return {
      ...searched,
      evaluated: false,
      outcome: null,
      handoff_cause: null,
      passed: null,
      judged: false,
      reason: null,
      answer: null,
      reference_retrieved: null,
    };
  }

  const referred = question.item_id?.toLowerCase();
  const evaluated = {
    ...searched,
    evaluated: true,
    reference_retrieved:
      referred === undefined ? null : retrieved.some((itemId) => itemId.toLowerCase() === referred),
  };
  const reference = question.expect === "answer" ? question.reference : null;

  const handoff = (cause: KnowledgeEvaluateHandoffCause): AiEvaluateResultEntry => ({
    ...evaluated,
    outcome: "handoff",
    handoff_cause: cause,
    // The conversation would go to a person: right when that was expected.
    passed: question.expect === "handoff",
    judged: false,
    reason: null,
    answer: null,
  });
  if (consult.status === "sensitive") return handoff("sensitive");
  if (consult.status !== "found") return handoff("no_match");

  const answered = {
    ...evaluated,
    outcome: "answered" as const,
    handoff_cause: null,
  };
  // The agent would answer where a person was expected: it does not pass,
  // and what it would say changes nothing, so it is not generated.
  if (reference === null) {
    return { ...answered, passed: false, judged: false, reason: null, answer: null };
  }

  const answer = await answerOf(round, consult.block, question.text);
  if (answer === null) {
    return { ...answered, passed: false, judged: false, reason: null, answer: null };
  }
  const verdict = await judge(round, { question: question.text, reference, answer });
  return { ...answered, passed: verdict.passed, judged: true, reason: verdict.reason, answer };
}

/** The failure of a round as it leaves it: with what every call of the round had spent. */
function roundFailure(error: unknown, usage: KnowledgeUsage | undefined): unknown {
  if (!(error instanceof KnowledgeTaskError)) return error;
  return new KnowledgeTaskError(error.code, { usage, cause: error.cause });
}

async function evaluateRound(
  deps: EvaluateDeps,
  organizationId: string,
  payload: AiEvaluatePayload,
): Promise<KnowledgeTaskOutcome<AiEvaluateResult>> {
  const profile = resolveRoundProfile(payload.agent_config);
  const answerModel = modelName(profile.model ?? deps.defaultModel);
  const judgeModel = modelName(deps.judgeModel);
  // The usage of a round names the model that answers, whichever call came last.
  const meter = new UsageMeter(answerModel);

  // The vectors of the changes, once for the round and before any model is
  // called: a change that cannot be embedded costs nothing.
  const search = await OverlaySearch.prepare(
    { embedder: deps.embedder, store: deps.vectorStore, chunker: deps.chunker },
    {
      organizationId,
      changes: payload.mode === "review" ? payload.changes : [],
      defaultTopK: deps.defaults.topK,
    },
  );

  // What the questions in flight share: where the next one starts, and the
  // first failure, which is the one of the round.
  const state: { next: number; failure: { error: unknown } | undefined } = {
    next: 0,
    failure: undefined,
  };
  const round: Round = {
    organizationId,
    locale: payload.locale,
    profile,
    defaults: deps.defaults,
    search,
    review: payload.mode === "review",
    meter,
    answerGateway: () => gatewayOf(deps.gatewayFor, profile.model, meter),
    judgeGateway: () => gatewayOf(deps.gatewayFor, deps.judgeModel, meter),
    proceed: () => {
      if (state.failure !== undefined) throw new RoundHalted();
    },
  };

  const questions = payload.questions;
  const entries = new Array<AiEvaluateResultEntry | undefined>(questions.length);
  /** Takes the next question until there is none, or until the round fails. */
  const work = async (): Promise<void> => {
    while (state.failure === undefined && state.next < questions.length) {
      const index = state.next++;
      const question = questions[index];
      if (question === undefined) continue;
      try {
        entries[index] = await evaluateQuestion(round, question);
      } catch (error) {
        // A question that was halted because of the failure adds nothing.
        state.failure ??= { error };
      }
    }
  };
  const parallel = Math.max(1, Math.min(Math.floor(deps.parallelism) || 1, questions.length));
  await Promise.all(Array.from({ length: parallel }, () => work()));

  if (state.failure !== undefined) throw roundFailure(state.failure.error, meter.usage());

  // In the order of the request, one entry for each question.
  const results = entries.filter((entry): entry is AiEvaluateResultEntry => entry !== undefined);
  const usage = meter.usage();
  return {
    result: {
      profile: profile.name,
      answer_model: answerModel,
      judge_model: results.some((entry) => entry.judged) ? judgeModel : null,
      results,
    },
    ...(usage === undefined ? {} : { usage }),
    calls: meter.calls,
  };
}

/**
 * The task of `ai.evaluate`, made once for the process: the gateways it asks
 * for are kept from one round to the next, one per model.
 */
export function createEvaluator(
  deps: EvaluateDeps,
): (
  organizationId: string,
  payload: AiEvaluatePayload,
) => Promise<KnowledgeTaskOutcome<AiEvaluateResult>> {
  const kept: EvaluateDeps = { ...deps, gatewayFor: keptGateways(deps.gatewayFor) };
  return (organizationId, payload) => evaluateRound(kept, organizationId, payload);
}
