/**
 * Per-execution trace recorder.
 *
 * Collects the steps of one execution attempt as contract entries
 * (`TraceEntry` of `openapi/agent-harness-v1.yaml`, 1.2.0) and sends them in
 * the background, in batches, through an injected `send` (normally
 * `sendTraces`).
 *
 * It exists for observability only, so it never delays, fails or changes an
 * execution: `record()` is synchronous, never throws and never waits, and
 * `close()` never rejects and always settles within a bounded time. Whatever
 * cannot be sent (full queue, cap reached, a value that cannot be summarized,
 * a send that fails) is counted as dropped.
 *
 * No log line carries anything of an entry nor the token: only the execution
 * id, the attempt, counts and the HTTP status.
 */

import type { TraceEntry } from "../integration/bevox-callback.js";

import { cutText, summarize, type TraceContentMode } from "./trace-content.js";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** Entries waiting to be sent, the batch in flight excluded. A step past it is dropped. */
export const MAX_WAITING_ENTRIES = 200;
/** Entries one recorder numbers and queues: the backend's cap per execution (contract 1.2.0). */
export const MAX_ENTRIES_PER_RECORDER = 500;
/** Waiting entries that send a batch at once. */
export const BATCH_THRESHOLD = 20;
/** Most entries in one batch (contract: 1 to 100). */
export const MAX_BATCH_ENTRIES = 100;
/** Most bytes of a batch's JSON body, in UTF-8. */
export const MAX_BATCH_BYTES = 512 * 1024;
/** Time after the first waiting entry at which a batch goes out anyway. */
export const BATCH_DELAY_MS = 2000;
/**
 * Longest wait for one `send`. The sender's own timeout (5 s) is the normal
 * bound; this guard covers a `send` that never settles.
 */
export const SEND_GUARD_MS = 6000;
/** Most bytes of one entry's JSON text, in UTF-8: past it the backend refuses the entry. */
export const MAX_ENTRY_BYTES = 16 * 1024;

/** Contract limits of `TraceEntry`. */
const MAX_CONTENT_LENGTH = 2000;
const MAX_NAME_LENGTH = 120;

/** Replaces `input` or `output` when the entry would be larger than MAX_ENTRY_BYTES. */
const TOO_LARGE_MARKER = { truncated: true } as const;

/** `{"traces":[` and `]}` around the entries of a batch. */
const BATCH_ENVELOPE_BYTES = Buffer.byteLength('{"traces":[]}', "utf8");

const TRACE_TYPES: ReadonlySet<string> = new Set<TraceEntry["type"]>([
  "thought",
  "action",
  "observation",
  "classification",
  "retrieval",
  "llm",
  "tool_call",
  "outcome",
]);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One step of an execution, as the harness describes it. */
export interface TraceStep {
  type: TraceEntry["type"];
  /** Role of the model call, tool name or pipeline agent name. */
  name?: string;
  /** Readable summary of the step. */
  content: string;
  durationMs?: number;
  model?: string;
  usage?: { promptTokens?: number; completionTokens?: number };
  costUsdMicros?: number;
  /** Raw input; summarized (masked, capped) before it leaves, or left out in `none` mode. */
  input?: unknown;
  /** Raw output; same treatment as `input`. */
  output?: unknown;
  isError?: boolean;
}

/** Pino-style logger: `(obj, msg)`. */
export interface TraceRecorderLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface TraceRecorderOptions {
  executionId: string;
  token: string;
  /** Attempt number written on every entry: an integer >= 1 (anything else is written as 1). */
  attempt: number;
  contentMode: TraceContentMode;
  /** Signature of `sendTraces`; injected so tests can use a fake. */
  send: (
    executionId: string,
    token: string,
    entries: TraceEntry[],
  ) => Promise<{ accepted: number; rejected: number }>;
  logger: TraceRecorderLogger;
  /** Clock for `timestamp`; defaults to the real clock. */
  now?: () => Date;
}

export interface TraceRecorderStats {
  /** Steps handed to `record()` before `close()`, dropped ones included. */
  recorded: number;
  /** Entries of batches the backend answered 2xx. */
  sent: number;
  /** Sum of `rejected` in the answers (entries that were sent but refused). */
  rejected: number;
  /** Steps discarded by the recorder. After `close()` resolves, recorded === sent + dropped. */
  dropped: number;
}

export interface TraceRecorder {
  /** Queues one step. Synchronous; never throws; does nothing after `close()`. */
  record(step: TraceStep): void;
  /** Sends what is left and stops. Never rejects; calling it again returns the same promise. */
  close(): Promise<void>;
  stats(): TraceRecorderStats;
}

interface QueuedEntry {
  entry: TraceEntry;
  /** UTF-8 bytes of the entry's JSON text. */
  bytes: number;
}

interface Batch {
  items: QueuedEntry[];
  /** Times it was handed to `send`. */
  tries: number;
}

type SendOutcome =
  | { kind: "ok"; accepted: number; rejected: number }
  | { kind: "error"; status: number | undefined }
  | { kind: "timeout" };

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

export function createTraceRecorder(options: TraceRecorderOptions): TraceRecorder {
  const { executionId, token, contentMode, send, logger } = options;
  const attempt =
    Number.isSafeInteger(options.attempt) && options.attempt >= 1 ? options.attempt : 1;
  const now = options.now ?? (() => new Date());

  const counts: TraceRecorderStats = { recorded: 0, sent: 0, rejected: 0, dropped: 0 };
  /** Entries waiting, oldest first. */
  let queue: QueuedEntry[] = [];
  /** A batch that failed once and goes out again before anything in `queue`. */
  let retry: Batch | null = null;
  /** Step numbers handed out so far; the next entry gets this one. */
  let nextStep = 0;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closing = false;
  let closePromise: Promise<void> | null = null;
  let warnedQueueFull = false;
  let warnedBuildError = false;

  const base = { execution_id: executionId, attempt };

  function safeLog(level: "info" | "warn", obj: Record<string, unknown>, msg: string): void {
    try {
      logger[level]({ ...base, ...obj }, msg);
    } catch {
      // A broken logger must not break the recorder.
    }
  }

  function waitingCount(): number {
    return queue.length + (retry ? retry.items.length : 0);
  }

  function drop(n: number): void {
    counts.dropped += n;
  }

  // -- record ----------------------------------------------------------------

  function record(step: TraceStep): void {
    if (closing) return;
    try {
      counts.recorded += 1;
      if (nextStep >= MAX_ENTRIES_PER_RECORDER || waitingCount() >= MAX_WAITING_ENTRIES) {
        drop(1);
        if (!warnedQueueFull) {
          warnedQueueFull = true;
          safeLog(
            "warn",
            { waiting: waitingCount(), numbered: nextStep },
            "Trace steps dropped: queue full or cap per execution reached",
          );
        }
        return;
      }

      let built: QueuedEntry | null;
      try {
        built = buildEntry(step, nextStep);
      } catch {
        built = null;
      }
      if (!built) {
        drop(1);
        if (!warnedBuildError) {
          warnedBuildError = true;
          safeLog("warn", {}, "Trace step dropped: it could not be turned into an entry");
        }
        return;
      }

      nextStep += 1;
      queue.push(built);
      if (waitingCount() >= BATCH_THRESHOLD) trigger();
      else armTimer();
    } catch {
      // Never reached in practice; the rule is that record() never throws.
    }
  }

  function buildEntry(step: TraceStep, stepNumber: number): QueuedEntry | null {
    if (!TRACE_TYPES.has(step.type)) return null;
    const summary = contentMode === "summary";

    const entry: TraceEntry = {
      step: stepNumber,
      attempt,
      timestamp: now().toISOString(),
      type: step.type,
      // The contract requires `content`; in `none` mode (or without text) it is the type.
      content:
        summary && typeof step.content === "string"
          ? cutText(step.content, MAX_CONTENT_LENGTH)
          : step.type,
    };
    if (typeof step.name === "string") entry.name = cutText(step.name, MAX_NAME_LENGTH);
    const durationMs = contractInteger(step.durationMs);
    if (durationMs !== undefined) entry.duration_ms = durationMs;
    if (typeof step.model === "string") entry.model = cutText(step.model, MAX_NAME_LENGTH);
    const promptTokens = contractInteger(step.usage?.promptTokens);
    const completionTokens = contractInteger(step.usage?.completionTokens);
    if (promptTokens !== undefined || completionTokens !== undefined) {
      entry.usage = {};
      if (promptTokens !== undefined) entry.usage.prompt_tokens = promptTokens;
      if (completionTokens !== undefined) entry.usage.completion_tokens = completionTokens;
    }
    const costUsdMicros = contractInteger(step.costUsdMicros);
    if (costUsdMicros !== undefined) entry.cost_usd_micros = costUsdMicros;
    if (summary) {
      const input = summarize(step.input, "summary");
      if (input !== undefined) entry.input = input;
      const output = summarize(step.output, "summary");
      if (output !== undefined) entry.output = output;
    }
    if (typeof step.isError === "boolean") entry.is_error = step.isError;

    return fitEntry(entry);
  }

  /** Shortens output, then input, then content until the entry fits MAX_ENTRY_BYTES. */
  function fitEntry(entry: TraceEntry): QueuedEntry | null {
    let bytes = entryBytes(entry);
    if (bytes <= MAX_ENTRY_BYTES) return { entry, bytes };
    if (entry.output !== undefined) {
      entry.output = { ...TOO_LARGE_MARKER };
      bytes = entryBytes(entry);
      if (bytes <= MAX_ENTRY_BYTES) return { entry, bytes };
    }
    if (entry.input !== undefined) {
      entry.input = { ...TOO_LARGE_MARKER };
      bytes = entryBytes(entry);
      if (bytes <= MAX_ENTRY_BYTES) return { entry, bytes };
    }
    // Defensive: with the contract limits above, content alone always fits.
    while (entry.content.length > 0) {
      entry.content = cutText(entry.content, Math.floor(entry.content.length / 2));
      bytes = entryBytes(entry);
      if (bytes <= MAX_ENTRY_BYTES) return { entry, bytes };
    }
    return null;
  }

  // -- sending ---------------------------------------------------------------

  function armTimer(): void {
    if (timer || closing) return;
    timer = setTimeout(() => {
      timer = null;
      trigger();
    }, BATCH_DELAY_MS);
    timer.unref?.();
  }

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  /** Starts one batch unless one is in flight or nothing waits. */
  function trigger(): void {
    if (inFlight || closing || waitingCount() === 0) return;
    clearTimer();
    const batch = takeBatch();
    if (!batch) return;
    inFlight = deliver(batch)
      .catch(() => "failed" as const)
      .then((result) => {
        inFlight = null;
        if (closing) return;
        if (result === "ok" && waitingCount() >= BATCH_THRESHOLD) trigger();
        else if (waitingCount() > 0) armTimer();
      });
  }

  /** The retry batch if there is one, else the oldest waiting entries within the batch limits. */
  function takeBatch(): Batch | null {
    if (retry) {
      const batch = retry;
      retry = null;
      return batch;
    }
    if (queue.length === 0) return null;
    let bytes = BATCH_ENVELOPE_BYTES;
    let count = 0;
    while (count < queue.length && count < MAX_BATCH_ENTRIES) {
      const extra = queue[count].bytes + (count > 0 ? 1 : 0); // the comma
      if (count > 0 && bytes + extra > MAX_BATCH_BYTES) break;
      bytes += extra;
      count += 1;
    }
    const items = queue.slice(0, count);
    queue = queue.slice(count);
    return { items, tries: 0 };
  }

  /**
   * Sends one batch and settles its fate: sent, back in front for its one
   * retry, or dropped. Once `close()` was called, a send that never answers
   * or a batch that fails for good gives up on everything left.
   */
  async function deliver(batch: Batch): Promise<"ok" | "failed"> {
    batch.tries += 1;
    const outcome = await sendOnce(batch.items.map((i) => i.entry));
    const n = batch.items.length;

    if (outcome.kind === "ok") {
      counts.sent += n;
      counts.rejected += outcome.rejected;
      if (outcome.rejected > 0) {
        safeLog(
          "warn",
          { accepted: outcome.accepted, rejected: outcome.rejected },
          "Trace entries rejected by the backend",
        );
      }
      return "ok";
    }

    const status = outcome.kind === "timeout" ? "timeout" : (outcome.status ?? "network");
    const retryable =
      outcome.kind === "timeout" || outcome.status === undefined || outcome.status >= 500;

    if (closing && outcome.kind === "timeout") {
      drop(n);
      safeLog("warn", { entries: n, status, retry: false }, "Trace batch send failed");
      abandonWaiting();
      return "failed";
    }
    if (retryable && batch.tries < 2) {
      retry = batch;
      trimQueue();
      safeLog("warn", { entries: n, status, retry: true }, "Trace batch send failed");
      return "failed";
    }
    drop(n);
    safeLog("warn", { entries: n, status, retry: false }, "Trace batch send failed");
    if (closing && retryable) abandonWaiting();
    return "failed";
  }

  /** One call to `send`, bounded by SEND_GUARD_MS. Never rejects. */
  async function sendOnce(entries: TraceEntry[]): Promise<SendOutcome> {
    let guard: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<SendOutcome>((resolve) => {
      guard = setTimeout(() => resolve({ kind: "timeout" }), SEND_GUARD_MS);
      guard.unref?.();
    });
    const attemptSend = (async (): Promise<SendOutcome> => {
      try {
        const answer: unknown = await send(executionId, token, entries);
        const fields =
          typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {};
        return {
          kind: "ok",
          accepted: countOf(fields["accepted"]),
          rejected: countOf(fields["rejected"]),
        };
      } catch (err) {
        return { kind: "error", status: statusOf(err) };
      }
    })();
    try {
      return await Promise.race([attemptSend, timeout]);
    } finally {
      clearTimeout(guard);
    }
  }

  /** Over the waiting cap (a batch came back for its retry): drop the newest entries. */
  function trimQueue(): void {
    const excess = waitingCount() - MAX_WAITING_ENTRIES;
    if (excess > 0) {
      const keep = Math.max(0, queue.length - excess);
      drop(queue.length - keep);
      queue = queue.slice(0, keep);
    }
  }

  function abandonWaiting(): void {
    drop(waitingCount());
    queue = [];
    retry = null;
  }

  // -- close -----------------------------------------------------------------

  async function drain(): Promise<void> {
    try {
      while (inFlight) await inFlight;
      for (;;) {
        const batch = takeBatch();
        if (!batch) break;
        await deliver(batch);
      }
    } catch {
      abandonWaiting();
    }
    if (counts.recorded > 0) {
      safeLog(
        "info",
        {
          recorded: counts.recorded,
          sent: counts.sent,
          rejected: counts.rejected,
          dropped: counts.dropped,
        },
        "Trace steps recorded",
      );
    }
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closing = true;
    clearTimer();
    closePromise = drain().catch(() => undefined);
    return closePromise;
  }

  function stats(): TraceRecorderStats {
    return { ...counts };
  }

  return { record, close, stats };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A number as the contract's non-negative integer: rounded, or undefined when
 * it is not a finite number >= 0 (or is too large to be exact).
 */
function contractInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded : undefined;
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** HTTP status carried by a failed send (TraceSendError has one), else undefined. */
function statusOf(err: unknown): number | undefined {
  try {
    if (typeof err !== "object" || err === null) return undefined;
    const status = (err as { status?: unknown }).status;
    return typeof status === "number" && Number.isInteger(status) ? status : undefined;
  } catch {
    return undefined;
  }
}

function entryBytes(entry: TraceEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}
