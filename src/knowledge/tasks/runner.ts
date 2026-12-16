/**
 * One structured model call for a knowledge task (contract 1.4.0), in the
 * way `runJudge` (`src/evals/judge-prompt.ts`) makes one: `responseSchema`,
 * temperature 0, the content in delimited blocks and Zod on the answer.
 *
 * What it adds, because the request is paid for and answered to the backend:
 *  - An answer out of the format is asked for once more in the same request,
 *    with the answer and a fixed reminder after it. A second answer out of
 *    the format fails the task with `llm_invalid_output`: the worker does not
 *    retry that, since another attempt would pay for the same answer.
 *  - A failure of the call itself fails the task with `llm_failed`. The
 *    gateway has its own retries, so there is no second call here.
 *  - `usage` sums the tokens of every call the request made, and a failure
 *    carries what was spent before it. A request that makes several
 *    structured calls (contract 1.5.0) hands the same `UsageMeter` to each
 *    of them, so the sum is of the whole request. A request that calls two
 *    models (an evaluation round: one answers, one judges) gives its meter
 *    the model the usage names.
 *
 * Nothing here logs: neither a prompt nor an answer ever leaves this module
 * except in the value the task accepts.
 */
import type { z } from "zod";

import type { LLMGateway, LLMMessage, LLMResponse } from "../../integration/llm-gateway.js";
import { calculateCostMicros, isModelPriced } from "../../observability/cost-calculator.js";
import { KNOWLEDGE_USAGE_MODEL_MAX_LENGTH, type KnowledgeUsage } from "../messages.js";

import { KnowledgeTaskError } from "./errors.js";
import { FORMAT_REMINDER } from "./prompts.js";
import type { SimilarItemsDeps } from "./similar.js";

/** What a task needs: the model, and the search copy to read published items from. */
export interface KnowledgeTaskDeps extends SimilarItemsDeps {
  /** The gateway of the tasks, made once for the process. */
  gateway: LLMGateway;
}

/** What a task returns: the `result` of its kind, and `usage` when a model was called. */
export interface KnowledgeTaskOutcome<R> {
  result: R;
  usage?: KnowledgeUsage;
  /**
   * How many model calls the request made, for the log of the worker. Only a
   * task that makes several says it.
   */
  calls?: number;
}

/** The purpose each task declares on its model calls (`meta.purpose`). */
export const KNOWLEDGE_TASK_PURPOSES = {
  suggest: "knowledge:suggest",
  validate: "knowledge:validate",
  triage: "knowledge:triage",
  generate: "knowledge:generate",
  /** The answer of the agent to a test question of an evaluation round. */
  evaluateAnswer: "knowledge:evaluate:answer",
  /** The judgement of that answer against the reference. */
  evaluateJudge: "knowledge:evaluate:judge",
  /** One group of similar items of an audit report. */
  audit: "knowledge:audit",
  /** The answer to one message of a conversation with the auditor. */
  auditChat: "knowledge:audit:chat",
} as const;

export type KnowledgeTaskPurpose =
  (typeof KNOWLEDGE_TASK_PURPOSES)[keyof typeof KNOWLEDGE_TASK_PURPOSES];

/** The first call and one more after an answer out of the format. */
const MAX_CALLS = 2;

/** One task as the runner sees it: what to send and how to read the answer. */
export interface StructuredTask<A, T> {
  purpose: KnowledgeTaskPurpose;
  organizationId: string;
  /** Fixed text of the task. Nothing of the request goes in it. */
  system: string;
  /** The content of the request, in delimited blocks. */
  user: string;
  /** JSON Schema of the answer, sent to the provider. */
  responseSchema: Record<string, unknown>;
  maxTokens: number;
  /** The shape of a well-formed answer. */
  answerSchema: z.ZodType<A>;
  /**
   * What the task makes of a well-formed answer, or `null` when the answer is
   * out of the format after all (an id the model was not given, a result the
   * contract refuses).
   */
  accept: (answer: A) => T | null;
}

/** A token figure as the contract carries it: a whole number, never negative. */
function tokens(figure: number): number {
  return Number.isFinite(figure) && figure > 0 ? Math.round(figure) : 0;
}

/** A model name as a result carries it: within the limit of the contract, never empty. */
export function modelName(model: string): string {
  return model.slice(0, KNOWLEDGE_USAGE_MODEL_MAX_LENGTH) || "unknown";
}

/**
 * What the calls of one request used. A task that makes one structured call
 * never sees it; a task that makes several creates one and hands it to each
 * call, and reads from it what the request has spent so far.
 *
 * The usage names one model. Without `named` it is the model of the last
 * response, which is the only model of a task that calls one. A task that
 * calls two models says which one the usage names: the tokens of every call
 * are added up, and each call is priced by the model that answered it.
 */
export class UsageMeter {
  private inputTokens = 0;
  private outputTokens = 0;
  /** `null` once a call used a model the price table does not have. */
  private costMicros: number | null = 0;
  private model: string | undefined;
  private answered = 0;

  /** @param named The model the usage names, whatever model answered each call. */
  constructor(private readonly named?: string) {}

  /** How many calls answered, the ones that answered out of the format included. */
  get calls(): number {
    return this.answered;
  }

  add(response: LLMResponse): void {
    const input = tokens(response.usage.input_tokens);
    const output = tokens(response.usage.output_tokens);
    this.answered += 1;
    this.inputTokens += input;
    this.outputTokens += output;
    if (this.costMicros !== null) {
      this.costMicros = isModelPriced(response.model)
        ? this.costMicros + calculateCostMicros(response.model, input, output)
        : null;
    }
    this.model = modelName(this.named ?? response.model);
  }

  /** `undefined` while no call has answered: there is nothing to report. */
  usage(): KnowledgeUsage | undefined {
    if (this.model === undefined) return undefined;
    return {
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
      cost_usd_micros: this.costMicros,
      model: this.model,
    };
  }
}

// A provider that does not enforce the schema may wrap the object in a fence.
const FENCED = /^```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/;

/** The answer as JSON, or nothing when it is not JSON. */
function readJson(content: string | null): { json: unknown } | null {
  const text = (content ?? "").trim();
  if (text === "") return null;
  const fenced = FENCED.exec(text);
  try {
    return { json: JSON.parse(fenced?.[1] ?? text) as unknown };
  } catch {
    return null;
  }
}

/** What the task accepts of the answer, or `null` when it is out of the format. */
function read<A, T>(task: StructuredTask<A, T>, content: string | null): { value: T } | null {
  const parsed = readJson(content);
  if (parsed === null) return null;
  const answer = task.answerSchema.safeParse(parsed.json);
  if (!answer.success) return null;
  const value = task.accept(answer.data);
  return value === null ? null : { value };
}

/**
 * Runs the task: one call, and one more when the first answer is out of the
 * format. Throws `KnowledgeTaskError` with `llm_failed` or
 * `llm_invalid_output`, carrying the usage of the calls that answered.
 *
 * With a `meter` of the caller, the calls are added to it: the usage
 * returned, and the one a failure carries, are then of every call the meter
 * has seen, the earlier ones of the same request included.
 */
export async function runStructuredTask<A, T>(
  gateway: LLMGateway,
  task: StructuredTask<A, T>,
  meter: UsageMeter = new UsageMeter(),
): Promise<{ value: T; usage: KnowledgeUsage }> {
  const messages: LLMMessage[] = [
    { role: "system", content: task.system },
    { role: "user", content: task.user },
  ];

  for (let call = 1; call <= MAX_CALLS; call++) {
    let response: LLMResponse;
    try {
      response = await gateway.complete({
        messages: [...messages],
        responseSchema: task.responseSchema,
        temperature: 0,
        maxTokens: task.maxTokens,
        meta: { organizationId: task.organizationId, purpose: task.purpose },
      });
    } catch (err) {
      throw new KnowledgeTaskError("llm_failed", { usage: meter.usage(), cause: err });
    }
    meter.add(response);

    const accepted = read(task, response.content);
    const usage = meter.usage();
    if (accepted !== null && usage !== undefined) return { value: accepted.value, usage };

    // The model sees what it wrote and is asked again. An empty answer has
    // nothing to show: the same two messages are sent again.
    if (response.content !== null && response.content.trim() !== "") {
      messages.push(
        { role: "assistant", content: response.content },
        { role: "user", content: FORMAT_REMINDER },
      );
    }
  }

  // No cause: what the model wrote stays out of the error.
  throw new KnowledgeTaskError("llm_invalid_output", { usage: meter.usage() });
}
