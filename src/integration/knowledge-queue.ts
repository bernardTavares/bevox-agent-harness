/**
 * The knowledge queues (contract 1.4.0): the worker that consumes the
 * requests queue and the producer of the results queue.
 *
 * The backend puts a `KnowledgeRequest` on the requests queue. The worker
 * runs the operation of its `kind` on the search copy (`KnowledgeIndexer`)
 * and answers on the results queue with a `KnowledgeResult`, in a job named
 * after the kind:
 *
 *  - valid request, operation done: `done`, with the result of the kind;
 *  - data out of the format: `failed` with `invalid_payload`, at once, and
 *    the job fails without retry. When `request_id`, `organization_id` and
 *    `kind` cannot be read there is no result: a result needs the three;
 *  - the operation fails: nothing before the last attempt (BullMQ retries);
 *    on the last attempt, `failed` with the code of the failure;
 *  - valid request of a kind that calls a model (`ai.*`, contract 1.4.0):
 *    `failed` with `internal`, at once, and the job fails without retry.
 *    The worker does not run these tasks yet: they arrive with the next
 *    change.
 *
 * A result that cannot be published fails the job, which is retried: every
 * operation is idempotent.
 *
 * Nothing here logs or publishes the content of an item, or the error text
 * of a provider or of the database: log lines carry ids, the kind, the
 * status, counts and codes.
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
  indexDeleteResultSchema,
  indexReconcileResultSchema,
  indexUpsertResultSchema,
  knowledgeRequestSchema,
  type KnowledgeAiRequest,
  type KnowledgeIndexRequest,
  type KnowledgeRequest,
  type KnowledgeRequestKind,
  type KnowledgeResult,
  type KnowledgeResultErrorCode,
} from "../knowledge/messages.js";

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

/** The producer side of the results queue: all the worker needs from it. */
export type KnowledgeResultsProducer = Pick<Queue<KnowledgeResult>, "add">;

export interface KnowledgeProcessorDeps {
  indexer: KnowledgeIndexer;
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

/** What a `failed` result needs from a request that is otherwise invalid. */
const envelopeSchema = z.object({
  request_id: z.string().uuid(),
  organization_id: z.string().uuid(),
  kind: z.enum(KNOWLEDGE_REQUEST_KINDS),
});

type Envelope = { request_id: string; organization_id: string; kind: KnowledgeRequestKind };

function failedResult(envelope: Envelope, code: KnowledgeResultErrorCode): KnowledgeResult {
  return {
    request_id: envelope.request_id,
    organization_id: envelope.organization_id,
    kind: envelope.kind,
    status: "failed",
    error: { code, message: KNOWLEDGE_ERROR_MESSAGES[code] },
  };
}

function errorCode(err: unknown): KnowledgeResultErrorCode {
  return err instanceof KnowledgeIndexError ? err.code : "internal";
}

const CAUSE_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const CAUSE_CODE = /^[A-Z0-9_]{1,32}$/;

/**
 * What a log line may say about the cause of a failure: the name of its
 * class and a short code (an SQLSTATE, an errno, an HTTP status). Never its
 * message, which can quote what was sent to a provider or to the database.
 */
function describeCause(err: unknown): { cause_name?: string; cause_code?: string } {
  const cause: unknown = err instanceof KnowledgeIndexError ? err.cause : err;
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

/** A request of a kind that calls a model (`ai.*`), which the worker does not run yet. */
function isAiRequest(request: KnowledgeRequest): request is KnowledgeAiRequest {
  return (KNOWLEDGE_AI_KINDS as readonly string[]).includes(request.kind);
}

/** The item of a request, for the log: a reconcile has none. */
function itemOf(request: KnowledgeIndexRequest): { item_id?: string } {
  return request.kind === "index.reconcile" ? {} : { item_id: request.payload.item_id };
}

/** Runs the operation of the kind and returns the `result` of a done message and its counts. */
async function run(
  indexer: KnowledgeIndexer,
  request: KnowledgeIndexRequest,
): Promise<{ result: Record<string, unknown>; counts: Record<string, number | boolean> }> {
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

/** The function the worker runs for each job of the requests queue. */
export function createKnowledgeProcessor(
  deps: KnowledgeProcessorDeps,
): (job: Job) => Promise<void> {
  const { indexer, results, logger } = deps;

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

    if (isAiRequest(request)) {
      // The tasks that call a model arrive with the next change. Until then
      // such a request is answered at once and is not retried: another
      // attempt would end the same way. The log carries ids and the kind,
      // never the payload: the text of an `ai.triage` is customer speech.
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

    let outcome: Awaited<ReturnType<typeof run>>;
    try {
      outcome = await run(indexer, request);
    } catch (err) {
      const code = errorCode(err);
      const failure = { ...fields, error_code: code, ...describeCause(err) };
      if (attempt < attempts) {
        logger.warn({ ...failure, status: "retrying" }, "knowledge request failed: will retry");
        throw err;
      }
      logger.error({ ...failure, status: "failed" }, "knowledge request failed");
      await publish(failedResult(request, code), fields);
      throw err;
    }

    await publish(
      {
        request_id: request.request_id,
        organization_id: request.organization_id,
        kind: request.kind,
        status: "done",
        result: outcome.result,
      },
      fields,
    );
    logger.info({ ...fields, status: "done", ...outcome.counts }, "knowledge request done");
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
    // For a job whose producer set no retention: what the contract recommends.
    removeOnComplete: { age: 3600 },
    removeOnFail: { age: 86400 },
  });

  // Without a listener an `error` event of the worker would be thrown.
  worker.on("error", (err) => {
    opts.logger.error(describeCause(err), "knowledge worker error");
  });

  return worker;
}
