/**
 * The knowledge queues (contract 1.6.0): the worker that consumes the
 * requests queue, the worker that consumes the batch queue and the producer
 * of the results queue.
 *
 * The backend puts a `KnowledgeRequest` on the requests queue, or on the
 * batch queue when the request is a long one. A worker runs what its `kind`
 * asks for and answers on the results queue with a `KnowledgeResult`, in a
 * job named after the kind. A request of an `index.*` kind is an operation
 * on the search copy (`KnowledgeIndexer`); a request of an `ai.*` kind is a
 * task that calls a model (`KnowledgeTasks`) and leaves the copy as it is.
 *
 * Two workers, one processor. The batch queue keeps the long requests
 * (minutes each) away from the short ones, so that a long one never holds
 * the publishing of an item or a triage. The data of the job decides what
 * runs, not the queue it came on: a long kind that arrives on the requests
 * queue, and a short kind that arrives on the batch queue, are processed all
 * the same.
 *
 *  - valid request, done: `done`, with the result of the kind, checked with
 *    the strict schema of the kind before it is published;
 *  - data out of the format: `failed` with `invalid_payload`, at once, and
 *    the job fails without retry. When `request_id`, `organization_id` and
 *    `kind` cannot be read there is no result: a result needs the three;
 *  - it fails: nothing before the last attempt (BullMQ retries); on the last
 *    attempt, `failed` with the code of the failure;
 *  - the model answered out of the format (`llm_invalid_output`): `failed`
 *    at once, and the job fails without retry. The task already asked the
 *    model twice, and another attempt would pay for the same answer;
 *  - an `ai.*` request in a worker with no model for the tasks: `failed`
 *    with `llm_failed`, at once, and the job fails without retry;
 *  - valid request of the conversation with the auditor (`ai.audit_chat`,
 *    contract 1.6.0): `failed` with `internal`, at once, and the job fails
 *    without retry, with or without a model for the tasks. This worker does
 *    not run it yet: its task arrives with its own module. The report of
 *    the auditor (`ai.audit`) does run, as every other long kind.
 *
 * `usage` goes on the result whenever a model answered, with `done` and with
 * `failed`. It is what the attempt that produced the result used. An
 * evaluation round (`ai.evaluate`) calls two models: its usage names the one
 * that answered and adds up the calls of both. An audit report (`ai.audit`)
 * adds up one call for each group of items it showed to the model.
 *
 * A result that cannot be published fails the job, which is retried: an
 * operation on the copy is idempotent, and a task runs again.
 *
 * Nothing here logs the content of an item or of a request, what a task
 * produced, or the error text of a provider or of the database: log lines
 * carry ids, the kind, the status, counts, tokens, the model and codes. The
 * result of an `ai.*` kind does carry what the task produced; a log line
 * never does.
 */
import {
  Queue,
  UnrecoverableError,
  Worker,
  type ConnectionOptions,
  type Job,
  type JobsOptions,
} from "bullmq";
import type { Logger } from "pino";
import { z } from "zod";

import { getEnv } from "../config/env.js";
import { KnowledgeIndexError, type KnowledgeIndexer } from "../knowledge/indexer.js";
import {
  KNOWLEDGE_AI_KINDS,
  KNOWLEDGE_ERROR_MESSAGES,
  KNOWLEDGE_REQUEST_KINDS,
  aiAuditResultSchema,
  aiEvaluateResultSchema,
  aiGenerateQuestionsResultSchema,
  aiSuggestAnswerResultSchema,
  aiTriageResultSchema,
  aiValidateResultSchema,
  indexDeleteResultSchema,
  indexReconcileResultSchema,
  indexUpsertResultSchema,
  knowledgeRequestSchema,
  type KnowledgeAiKind,
  type KnowledgeAiRequest,
  type KnowledgeIndexRequest,
  type KnowledgeRequest,
  type KnowledgeRequestKind,
  type KnowledgeResult,
  type KnowledgeResultErrorCode,
  type KnowledgeUsage,
} from "../knowledge/messages.js";
import { KnowledgeTaskError } from "../knowledge/tasks/errors.js";
import { distinctItems } from "../knowledge/tasks/generate.js";
import type { KnowledgeTaskOutcome } from "../knowledge/tasks/runner.js";
import type { KnowledgeTasks } from "../knowledge/tasks/tasks.js";

/**
 * Options of every job on the results queue: kept for 1 hour when done and
 * for 24 hours when failed, and tried a few times with backoff, for a
 * backend that is consuming slowly or failing for a moment.
 */
export const KNOWLEDGE_RESULT_JOB_OPTIONS = {
  removeOnComplete: { age: 3600 },
  removeOnFail: { age: 86400 },
  attempts: 5,
  backoff: { type: "exponential", delay: 5000 },
} as const satisfies JobsOptions;

/**
 * How long a worker keeps a job of the requests queue or of the batch queue
 * whose producer set no retention: what the contract recommends, the same on
 * the two queues.
 */
const KNOWLEDGE_REQUEST_JOB_RETENTION = {
  removeOnComplete: { age: 3600 },
  removeOnFail: { age: 86400 },
} as const;

/** The producer side of the results queue: all the worker needs from it. */
export type KnowledgeResultsProducer = Pick<Queue<KnowledgeResult>, "add">;

export interface KnowledgeProcessorDeps {
  indexer: KnowledgeIndexer;
  /**
   * The tasks of the `ai.*` kinds. Absent in a worker with no model to run
   * them with: it still keeps the search copy, and answers a request of an
   * `ai.*` kind `failed` with `llm_failed`, at once.
   */
  tasks?: KnowledgeTasks;
  results: KnowledgeResultsProducer;
  logger: Logger;
}

export interface KnowledgeWorkerOptions extends KnowledgeProcessorDeps {
  /** Redis of the execution queue. */
  connection: ConnectionOptions;
  requestsQueueName: string;
  /** Default: `KNOWLEDGE_WORKER_CONCURRENCY`. */
  concurrency?: number;
}

export interface KnowledgeBatchWorkerOptions extends KnowledgeProcessorDeps {
  /** Redis of the execution queue. */
  connection: ConnectionOptions;
  batchQueueName: string;
  /** Default: `KNOWLEDGE_BATCH_WORKER_CONCURRENCY`. */
  concurrency?: number;
}

/**
 * How the worker of the batch queue holds a job that runs for minutes.
 *
 * In BullMQ a job has no time limit of its own. What tells a running job
 * from an abandoned one is its lock, a key that expires: while the worker
 * runs the job, a timer of the worker renews the lock, however long the job
 * takes, and the stalled check hands a job to another worker only when its
 * lock is gone. So a long job is never taken for a stalled one while its
 * process is alive, its event loop turns and Redis answers: the task awaits
 * the model and the database, and never holds the loop.
 *
 * The four values are the defaults of BullMQ 5.76, which already guarantee
 * this. They are written out so that the guarantee does not depend on the
 * defaults of a later version. Read in the installed package, under
 * `bullmq/dist/esm`: `interfaces/worker-options.d.ts` (the options),
 * `classes/worker.js` (the defaults; `close()` waits for the running jobs
 * before it stops the renewal), `classes/lock-manager.js` (the timer),
 * `commands/extendLocks-1.lua` and `commands/moveStalledJobsToWait-8.lua`
 * (the lock and the check).
 */
export const KNOWLEDGE_BATCH_LOCK_OPTIONS = {
  /**
   * How long the lock of a job lives when nothing renews it: a job is handed
   * to another worker only after its worker went this long without renewing,
   * which a live process does not do. It is also how long a job of a process
   * that died waits before another worker can take it.
   */
  lockDuration: 30_000,
  /**
   * The pace of the renewal: the lock of every running job is set again to
   * `lockDuration` when it was last set more than half of this ago, checked
   * every half of this. At half the lock duration, as BullMQ recommends, the
   * lock is renewed with at least half of its life left.
   */
  lockRenewTime: 15_000,
  /**
   * How often this worker looks for jobs of the queue whose lock is gone. A
   * job is moved back to wait only when two checks in a row saw it running
   * and its lock no longer exists; a renewal in between clears the mark.
   */
  stalledInterval: 30_000,
  /**
   * How many times a job is run again after its worker died: once. A job
   * that loses its worker a second time is failed by BullMQ, with no result:
   * the backend's own deadline ends that request.
   */
  maxStalledCount: 1,
} as const;

/** What a `failed` result needs from a request that is otherwise invalid. */
const envelopeSchema = z.object({
  request_id: z.string().uuid(),
  organization_id: z.string().uuid(),
  kind: z.enum(KNOWLEDGE_REQUEST_KINDS),
});

type Envelope = { request_id: string; organization_id: string; kind: KnowledgeRequestKind };

/** `usage` as a result carries it: the key is there only when a model answered. */
function usageOn(usage: KnowledgeUsage | undefined): { usage?: KnowledgeUsage } {
  return usage === undefined ? {} : { usage };
}

function failedResult(
  envelope: Envelope,
  code: KnowledgeResultErrorCode,
  usage?: KnowledgeUsage,
): KnowledgeResult {
  return {
    request_id: envelope.request_id,
    organization_id: envelope.organization_id,
    kind: envelope.kind,
    status: "failed",
    error: { code, message: KNOWLEDGE_ERROR_MESSAGES[code] },
    ...usageOn(usage),
  };
}

/**
 * A task returned something that is not the result of its kind. It is not
 * published: the request fails with `internal`, and with what was spent.
 */
class TaskResultError extends Error {
  constructor(readonly usage: KnowledgeUsage | undefined) {
    super("knowledge task: the result is not the one of its kind");
    this.name = "TaskResultError";
  }
}

function errorCode(err: unknown): KnowledgeResultErrorCode {
  return err instanceof KnowledgeIndexError || err instanceof KnowledgeTaskError
    ? err.code
    : "internal";
}

/** What the request had spent on the model when it failed, if anything. */
function usageOf(err: unknown): KnowledgeUsage | undefined {
  return err instanceof KnowledgeTaskError || err instanceof TaskResultError
    ? err.usage
    : undefined;
}

/** What a log line says of the usage: the tokens, the estimate and the model. */
function usageFields(usage: KnowledgeUsage | undefined): Record<string, number | string | null> {
  if (usage === undefined) return {};
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cost_usd_micros: usage.cost_usd_micros,
    model: usage.model,
  };
}

const CAUSE_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const CAUSE_CODE = /^[A-Z0-9_]{1,32}$/;

/**
 * What a log line may say about the cause of a failure: the name of its
 * class and a short code (an SQLSTATE, an errno, an HTTP status). Never its
 * message, which can quote what was sent to a provider or to the database.
 */
function describeCause(err: unknown): { cause_name?: string; cause_code?: string } {
  const cause: unknown =
    err instanceof KnowledgeIndexError || err instanceof KnowledgeTaskError ? err.cause : err;
  if (typeof cause !== "object" || cause === null) return {};
  const { name, code, statusCode } = cause as {
    name?: unknown;
    code?: unknown;
    statusCode?: unknown;
  };
  const out: { cause_name?: string; cause_code?: string } = {};
  if (typeof name === "string" && CAUSE_NAME.test(name)) out.cause_name = name;
  if (typeof code === "string" && CAUSE_CODE.test(code)) {
    out.cause_code = code;
  } else if (typeof statusCode === "number" && Number.isInteger(statusCode)) {
    out.cause_code = String(statusCode);
  }
  return out;
}

/** A request of a kind that calls a model (`ai.*`). */
function isAiRequest(request: KnowledgeRequest): request is KnowledgeAiRequest {
  return (KNOWLEDGE_AI_KINDS as readonly string[]).includes(request.kind);
}

/**
 * The kinds this worker does not run yet: the conversation with the auditor
 * (contract 1.6.0), whose task arrives with its own module. A kind leaves
 * this list when its task arrives, and the switch of `runTask` then asks for
 * its case: the report of the auditor, `ai.audit`, left it that way.
 */
const KNOWLEDGE_PENDING_KINDS = ["ai.audit_chat"] as const satisfies readonly KnowledgeAiKind[];

/** A request of a kind whose task is not in this worker yet. */
type KnowledgePendingRequest = Extract<
  KnowledgeAiRequest,
  { kind: (typeof KNOWLEDGE_PENDING_KINDS)[number] }
>;

function isPendingRequest(request: KnowledgeRequest): request is KnowledgePendingRequest {
  return (KNOWLEDGE_PENDING_KINDS as readonly string[]).includes(request.kind);
}

/** A request of one of the kinds `KnowledgeTasks` runs. */
type KnowledgeTaskRequest = Exclude<KnowledgeAiRequest, KnowledgePendingRequest>;

/** The item of a request, for the log: only these kinds are about one item. */
function itemOf(request: KnowledgeRequest): { item_id?: string } {
  switch (request.kind) {
    case "index.upsert":
    case "index.delete":
    case "ai.validate":
      return { item_id: request.payload.item_id };
    default:
      return {};
  }
}

/** What a request that ran gives the worker: the `result` to publish and what to log of it. */
interface Outcome {
  result: Record<string, unknown>;
  /** Counts and codes of the result. Never content. */
  counts: Record<string, number | boolean | string>;
  /** Present when a model answered. */
  usage?: KnowledgeUsage;
}

/** The result of a task, checked with the strict schema of its kind. */
function checked<R>(schema: z.ZodType<R>, outcome: KnowledgeTaskOutcome<unknown>): R {
  const parsed = schema.safeParse(outcome.result);
  if (!parsed.success) throw new TaskResultError(outcome.usage);
  return parsed.data;
}

/** Runs the task of the kind and returns the `result` of a done message, its counts and the usage. */
async function runTask(tasks: KnowledgeTasks, request: KnowledgeTaskRequest): Promise<Outcome> {
  const organizationId = request.organization_id;
  switch (request.kind) {
    case "ai.suggest_answer": {
      const outcome = await tasks.suggestAnswer(organizationId, request.payload);
      const result = checked(aiSuggestAnswerResultSchema, outcome);
      const counts = {
        compared: result.compared,
        used_items: result.used_item_ids.length,
        missing: result.missing.length,
      };
      return { result, counts, ...usageOn(outcome.usage) };
    }
    case "ai.validate": {
      const outcome = await tasks.validate(organizationId, request.payload);
      const result = checked(aiValidateResultSchema, outcome);
      const counts = {
        verdict: result.verdict,
        compared: result.compared,
        findings: result.findings.length,
      };
      return { result, counts, ...usageOn(outcome.usage) };
    }
    case "ai.triage": {
      const outcome = await tasks.triage(organizationId, request.payload);
      const result = checked(aiTriageResultSchema, outcome);
      // The outcome and the reason are codes of the contract; the question
      // and the category of a new candidate are content, and stay out.
      const counts = {
        outcome: result.outcome,
        ...(result.outcome === "discard" ? { reason: result.reason } : {}),
        candidates: request.payload.candidates.length,
      };
      return { result, counts, ...usageOn(outcome.usage) };
    }
    case "ai.generate_questions": {
      const outcome = await tasks.generateQuestions(organizationId, request.payload);
      const result = checked(aiGenerateQuestionsResultSchema, outcome);
      // Counts only: the questions are in the result, never in the log. An
      // item that comes twice in the request is one item.
      const items = distinctItems(request.payload.items);
      const counts = {
        items: items.length,
        questions_asked: items.reduce(
          (sum, item) => sum + item.want,
          request.payload.off_base.want,
        ),
        questions_written: result.questions.length + result.dropped,
        dropped: result.dropped,
        model_calls: outcome.calls ?? 0,
      };
      return { result, counts, ...usageOn(outcome.usage) };
    }
    case "ai.evaluate": {
      const outcome = await tasks.evaluate(organizationId, request.payload);
      const result = checked(aiEvaluateResultSchema, outcome);
      // Counts and the mode only: the questions, the references, the answers
      // and the sentences of the judge are in the result, never in the log.
      const evaluated = result.results.filter((entry) => entry.evaluated);
      const counts = {
        mode: request.payload.mode,
        questions: request.payload.questions.length,
        evaluated: evaluated.length,
        passed: evaluated.filter((entry) => entry.passed === true).length,
        handoffs: evaluated.filter((entry) => entry.outcome === "handoff").length,
        judged: evaluated.filter((entry) => entry.judged).length,
        changes: request.payload.mode === "review" ? request.payload.changes.length : 0,
        model_calls: outcome.calls ?? 0,
      };
      return { result, counts, ...usageOn(outcome.usage) };
    }
    case "ai.audit": {
      const outcome = await tasks.audit(organizationId, request.payload);
      const result = checked(aiAuditResultSchema, outcome);
      // Counts only: the items in review, the explanations and the fixes are
      // in the request and in the result, never in the log, and neither are
      // the ids of the items, which a report has by the thousand.
      const counts = {
        published: request.payload.published.length,
        in_review: request.payload.in_review.length,
        audited: result.audited,
        skipped: result.skipped,
        groups: result.groups,
        groups_left_out: result.groups_left_out,
        findings: result.findings.length,
        findings_left_out: result.findings_left_out,
        model_calls: outcome.calls ?? 0,
      };
      return { result, counts, ...usageOn(outcome.usage) };
    }
  }
}

/** Runs the operation of the kind and returns the `result` of a done message and its counts. */
async function run(indexer: KnowledgeIndexer, request: KnowledgeIndexRequest): Promise<Outcome> {
  const organizationId = request.organization_id;
  switch (request.kind) {
    case "index.upsert": {
      const { chunks, reembedded, applied } = await indexer.upsert(organizationId, request.payload);
      const counts = { chunks, reembedded, applied };
      const result = indexUpsertResultSchema.parse({
        item_id: request.payload.item_id,
        version_id: request.payload.version_id,
        ...counts,
      });
      return { result, counts };
    }
    case "index.delete": {
      const { deleted, applied } = await indexer.delete(organizationId, request.payload);
      const counts = { deleted, applied };
      const result = indexDeleteResultSchema.parse({ item_id: request.payload.item_id, ...counts });
      return { result, counts };
    }
    case "index.reconcile": {
      const { deleted } = await indexer.reconcile(organizationId, request.payload.keep);
      const result = indexReconcileResultSchema.parse({ deleted });
      return { result, counts: { keep: request.payload.keep.length, deleted } };
    }
  }
}

/** The function a worker runs for each job, of the requests queue or of the batch queue. */
export function createKnowledgeProcessor(
  deps: KnowledgeProcessorDeps,
): (job: Job) => Promise<void> {
  const { indexer, tasks, results, logger } = deps;

  /** Publishes a result; a failure here fails the job, which is retried. */
  async function publish(result: KnowledgeResult, fields: Record<string, unknown>): Promise<void> {
    try {
      await results.add(result.kind, result, KNOWLEDGE_RESULT_JOB_OPTIONS);
    } catch (err) {
      logger.warn(
        { ...fields, status: result.status, ...describeCause(err) },
        "knowledge result not published: the job fails and is retried",
      );
      throw err;
    }
  }

  return async (job: Job): Promise<void> => {
    const data: unknown = job.data;
    const parsed = knowledgeRequestSchema.safeParse(data);

    if (!parsed.success) {
      // The job data decides, never the job name: an invalid request is not
      // rescued by a valid name.
      const envelope = envelopeSchema.safeParse(data);
      const fields = envelope.success
        ? {
            job_id: job.id,
            request_id: envelope.data.request_id,
            organization_id: envelope.data.organization_id,
            kind: envelope.data.kind,
          }
        : { job_id: job.id };
      logger.warn(
        { ...fields, status: "failed", error_code: "invalid_payload" },
        envelope.success
          ? "knowledge request refused: invalid payload"
          : "knowledge request refused: invalid payload, and no result is possible",
      );
      if (envelope.success) await publish(failedResult(envelope.data, "invalid_payload"), fields);
      throw new UnrecoverableError("knowledge request: invalid payload");
    }

    const request = parsed.data;

    if (isPendingRequest(request)) {
      // The task of the conversation with the auditor arrives with its own
      // module. Until then a valid request of that kind is answered at once
      // and is not retried: another attempt would end the same way. The log
      // carries ids and the kind, never the payload: the messages of a
      // conversation are content.
      const fields = {
        job_id: job.id,
        request_id: request.request_id,
        organization_id: request.organization_id,
        kind: request.kind,
      };
      logger.warn(
        { ...fields, status: "failed", error_code: "internal" },
        "knowledge request refused: the kind is not implemented yet",
      );
      await publish(failedResult(request, "internal"), fields);
      throw new UnrecoverableError("knowledge request: kind not implemented");
    }

    // What the request asks for. A task has none in a worker with no model.
    let work: (() => Promise<Outcome>) | undefined;
    if (!isAiRequest(request)) work = () => run(indexer, request);
    else if (tasks !== undefined) work = () => runTask(tasks, request);

    if (work === undefined) {
      // The request is answered at once and is not retried: another attempt
      // would end the same way. The log carries ids and the kind, never the
      // payload: the text of an `ai.triage` is customer speech, and the items
      // of an `ai.generate_questions`, the questions, the references, the
      // changes and the agent configuration of an `ai.evaluate` and the items
      // in review of an `ai.audit` are content.
      const fields = {
        job_id: job.id,
        request_id: request.request_id,
        organization_id: request.organization_id,
        kind: request.kind,
      };
      logger.warn(
        { ...fields, status: "failed", error_code: "llm_failed" },
        "knowledge request refused: this worker has no model for the tasks",
      );
      await publish(failedResult(request, "llm_failed"), fields);
      throw new UnrecoverableError("knowledge request: no model for the tasks");
    }

    const attempt = job.attemptsMade + 1;
    const attempts = job.opts.attempts ?? 1;
    const fields = {
      job_id: job.id,
      request_id: request.request_id,
      organization_id: request.organization_id,
      kind: request.kind,
      ...itemOf(request),
      attempt,
      attempts,
    };

    let outcome: Outcome;
    try {
      outcome = await work();
    } catch (err) {
      const code = errorCode(err);
      const usage = usageOf(err);
      const failure = { ...fields, error_code: code, ...usageFields(usage), ...describeCause(err) };
      if (code === "llm_invalid_output") {
        // The task asked the model twice already: another attempt of the job
        // would pay for the same answer.
        logger.error(
          { ...failure, status: "failed" },
          "knowledge request failed: the model answered out of the format",
        );
        await publish(failedResult(request, code, usage), fields);
        throw new UnrecoverableError("knowledge request: the model answered out of the format");
      }
      if (attempt < attempts) {
        logger.warn({ ...failure, status: "retrying" }, "knowledge request failed: will retry");
        throw err;
      }
      logger.error({ ...failure, status: "failed" }, "knowledge request failed");
      await publish(failedResult(request, code, usage), fields);
      throw err;
    }

    await publish(
      {
        request_id: request.request_id,
        organization_id: request.organization_id,
        kind: request.kind,
        status: "done",
        result: outcome.result,
        ...usageOn(outcome.usage),
      },
      fields,
    );
    logger.info(
      { ...fields, status: "done", ...outcome.counts, ...usageFields(outcome.usage) },
      "knowledge request done",
    );
  };
}

/** The queue the harness publishes results on. */
export function createKnowledgeResultsQueue(
  connection: ConnectionOptions,
  name: string,
): Queue<KnowledgeResult> {
  return new Queue<KnowledgeResult>(name, { connection });
}

/**
 * Starts the worker of the requests queue, in this process. The caller
 * closes it (and the results queue) at shutdown.
 */
export function startKnowledgeWorker(opts: KnowledgeWorkerOptions): Worker {
  const worker = new Worker(opts.requestsQueueName, createKnowledgeProcessor(opts), {
    connection: opts.connection,
    concurrency: opts.concurrency ?? getEnv().KNOWLEDGE_WORKER_CONCURRENCY,
    ...KNOWLEDGE_REQUEST_JOB_RETENTION,
  });

  // Without a listener an `error` event of the worker would be thrown.
  worker.on("error", (err) => {
    opts.logger.error(describeCause(err), "knowledge worker error");
  });

  return worker;
}

/**
 * Starts the worker of the batch queue, in this process: the same processor
 * as the worker of the requests queue, on the queue of the long requests,
 * with its own concurrency. The caller closes it at shutdown, before the
 * results queue.
 */
export function startKnowledgeBatchWorker(opts: KnowledgeBatchWorkerOptions): Worker {
  const worker = new Worker(opts.batchQueueName, createKnowledgeProcessor(opts), {
    connection: opts.connection,
    concurrency: opts.concurrency ?? getEnv().KNOWLEDGE_BATCH_WORKER_CONCURRENCY,
    // A job that runs for minutes keeps its lock: see the options.
    ...KNOWLEDGE_BATCH_LOCK_OPTIONS,
    ...KNOWLEDGE_REQUEST_JOB_RETENTION,
  });

  // Without a listener an `error` event of the worker would be thrown. A
  // lock that could not be renewed is reported as one, from inside the timer
  // of the renewal: thrown there, it would stop the renewal for good.
  worker.on("error", (err) => {
    opts.logger.error(describeCause(err), "knowledge batch worker error");
  });

  return worker;
}
