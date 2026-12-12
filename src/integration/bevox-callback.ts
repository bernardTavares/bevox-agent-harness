import { getHarnessConfig } from "../config/harness-config.js";
import { createLogger } from "../config/logger.js";
import { KNOWLEDGE_GAPS_MAX, type KnowledgeGap } from "../knowledge/signals.js";

const config = getHarnessConfig();
const logger = createLogger({ name: "bevox-callback", level: config.harness.logLevel });

const BASE_URL = config.bevox.callbackBaseUrl;

/** Headers every callback sends. */
function callbackHeaders(token: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "X-Execution-Token": token,
  };
}

/**
 * C10 — quando `idempotencyKey` é fornecido, injeta header
 * `Idempotency-Key` (ADR-023 / PRD §13.3). Backend de-duplica callbacks
 * `/complete` com mesma chave caso BullMQ reprocesse. `undefined` = sem
 * header (comportamento legado).
 */
async function post(
  path: string,
  token: string,
  body: unknown,
  idempotencyKey?: string,
): Promise<void> {
  const url = `${BASE_URL}${path}`;
  const headers = callbackHeaders(token);
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Bevox callback ${path} failed: ${res.status} ${text}`);
  }
}

/**
 * `components.schemas.TraceEntry` in openapi/agent-harness-v1.yaml (1.2.0).
 * The four required fields are the 1.1.0 ones; the rest are optional.
 * Limits (`content` ≤ 2000, `name`/`model` ≤ 120, integers ≥ 0, `attempt` ≥ 1)
 * live in the contract.
 */
export interface TraceEntry {
  step: number;
  type:
    | "thought"
    | "action"
    | "observation"
    | "classification"
    | "retrieval"
    | "llm"
    | "tool_call"
    | "outcome";
  content: string;
  timestamp: string;
  name?: string;
  /** Attempt the step belongs to (1-based); absent means 1. */
  attempt?: number;
  duration_ms?: number;
  model?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  cost_usd_micros?: number;
  /** Masked, truncated summary of the step's input. */
  input?: unknown;
  /** Masked, truncated summary of the step's output. */
  output?: unknown;
  is_error?: boolean;
}

export interface StreamChunk {
  chunk: string;
  index: number;
}

/**
 * Shape do callback `/complete` aceito pelo backend
 * (`CompleteCallbackSchema` em `bevox-backend/src/integration/harness-callbacks.schema.ts`).
 * Os 4 campos são **obrigatórios** — ausência → HTTP 400. Fonte canônica:
 * PRD §10.4 + ADR-006.
 *
 * Histórico: campo originalmente chamado `response`; renomeado para
 * `response_text` em 2026-06-02 após auditoria CRÍT #2 detectar que o
 * backend rejeitava (`response_text` é o nome obrigatório no schema Zod
 * desde Marco-1).
 */
export interface CompletePayload {
  response_text: string;
  sentiment: string;
  strategy: string;
  usage: { prompt_tokens: number; completion_tokens: number };
  proposals?: unknown[];
  /** Reason for a human handoff. Only sent with `strategy: "request-human"`. */
  handoff_reason?: string;
  /**
   * Searches of the knowledge base that found nothing, up to 5 (contract
   * 1.3.0). Absent when there is none and with every failure outcome. The
   * `query` of each one is customer speech: this field is never logged.
   */
  knowledge_gaps?: KnowledgeGap[];
}

export interface BuildCompleteOptions {
  responseText: string;
  sentiment?: string;
  strategy?: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
  proposals?: unknown[];
  handoffReason?: string;
  /** The gaps of the execution (`KnowledgeSignals.gaps`). Sent when not empty and the outcome is not a failure. */
  knowledgeGaps?: readonly KnowledgeGap[];
}

/** `CompletePayload.handoff_reason.maxLength` in openapi/agent-harness-v1.yaml. */
const HANDOFF_REASON_MAX_LENGTH = 500;

/** The failure outcomes: a `/complete` with one of them never carries `knowledge_gaps`. */
const FAILURE_STRATEGIES: ReadonlySet<string> = new Set([
  "failed",
  "aborted_timeout",
  "aborted_cost",
]);

/**
 * Helper canônico que SEMPRE preenche os 4 campos obrigatórios com
 * defaults seguros. Use em vez de construir o payload à mão em cada
 * call site (auditoria CRÍT #3: havia 6 sites omitindo `usage` →
 * HTTP 400). Defaults:
 * - `sentiment: "neutral"` quando o pipeline não computou um
 * - `strategy: "direct"` quando o engine não declarou um
 * - `usage: {0, 0}` quando o tracker não está ligado (TODO C13)
 *
 * `knowledge_gaps` goes in only when there is at least one gap, at most
 * KNOWLEDGE_GAPS_MAX of them, and never with a failure outcome. Each gap is
 * copied with the three fields of the contract.
 */
export function buildCompletePayload(opts: BuildCompleteOptions): CompletePayload {
  const strategy = opts.strategy ?? "direct";
  const gaps = FAILURE_STRATEGIES.has(strategy)
    ? []
    : (opts.knowledgeGaps ?? []).slice(0, KNOWLEDGE_GAPS_MAX);
  return {
    response_text: opts.responseText,
    sentiment: opts.sentiment ?? "neutral",
    strategy,
    usage: opts.usage ?? { prompt_tokens: 0, completion_tokens: 0 },
    ...(opts.proposals && opts.proposals.length > 0 ? { proposals: opts.proposals } : {}),
    ...(opts.handoffReason
      ? { handoff_reason: opts.handoffReason.slice(0, HANDOFF_REASON_MAX_LENGTH) }
      : {}),
    ...(gaps.length > 0
      ? {
          knowledge_gaps: gaps.map((gap) => ({
            mode: gap.mode,
            query: gap.query,
            best_score: gap.best_score,
          })),
        }
      : {}),
  };
}

/** Timeout of one `/traces` call. Shorter than the other callbacks': traces never hold an execution. */
const TRACES_TIMEOUT_MS = 5000;

/**
 * A `/traces` call that failed. `status` is the HTTP status of a non-2xx
 * answer; it is undefined for a network error or a timeout. The message holds
 * only the status: never the response body nor anything of the entries.
 */
export class TraceSendError extends Error {
  readonly status: number | undefined;

  constructor(status: number | undefined) {
    super(
      status === undefined
        ? "Bevox traces callback failed: network error or timeout"
        : `Bevox traces callback failed: ${status}`,
    );
    this.name = "TraceSendError";
    this.status = status;
  }
}

/** What the backend did with a batch: `accepted` stored, `rejected` refused (contract 1.2.0). */
export interface SendTracesResult {
  accepted: number;
  rejected: number;
}

/**
 * Sends a batch of trace steps (`POST /traces`, 1 to 100 entries, contract
 * 1.2.0). Returns the counts of the answer; a count that is missing or not a
 * non-negative integer reads as 0, so an older backend's answer, even with no
 * JSON body, gives `{ accepted: 0, rejected: 0 }`.
 *
 * Throws a TraceSendError on a non-2xx answer (with its status) and on a
 * network error or a timeout (without one). No retry here: the trace recorder
 * decides.
 */
export async function sendTraces(
  executionId: string,
  token: string,
  entries: TraceEntry[],
): Promise<SendTracesResult> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/api/v1/executions/${executionId}/traces`, {
      method: "POST",
      headers: callbackHeaders(token),
      body: JSON.stringify({ traces: entries }),
      signal: AbortSignal.timeout(TRACES_TIMEOUT_MS),
    });
  } catch {
    // The cause is left out on purpose: the error stays free of request data.
    throw new TraceSendError(undefined);
  }

  // Read (and, on failure, discard) the body; it never goes into the error.
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new TraceSendError(res.status);

  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    answer = undefined;
  }
  const fields =
    typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {};
  return { accepted: countOf(fields["accepted"]), rejected: countOf(fields["rejected"]) };
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export async function sendStream(
  executionId: string,
  token: string,
  chunk: string,
  index: number,
): Promise<void> {
  await post(`/api/v1/executions/${executionId}/stream`, token, { chunk, index });
}

/**
 * §a2 — sinal de status ao backend. O `meta` opcional carrega o contexto do
 * dead-letter authoritativo (`status='dead_letter'`, `action='retry_exhausted'`)
 * escrito pelo `worker.on("failed")` na tentativa final do attempts:7. O
 * `idempotencyKey` (ADR-023) vira header via `post` (NÃO entra no body); o
 * resto do `meta` vai no body junto com `status`.
 *
 * Retrocompat: `meta` é opcional → as chamadas existentes
 * `updateStatus(id, token, status)` (ex. "running") seguem com body `{ status }`.
 */
export interface StatusMeta {
  action?: "retry_exhausted";
  failedReason?: string;
  attemptsMade?: number;
  /** Contrato 1.2.0: número da tentativa (≥ 1), enviado com `running`. */
  attempt?: number;
  idempotencyKey?: string; // ADR-023 — vira header `Idempotency-Key`, não body
}

export async function updateStatus(
  executionId: string,
  token: string,
  status: string,
  meta?: StatusMeta,
): Promise<void> {
  const { idempotencyKey, ...body } = meta ?? {};
  await post(
    `/api/v1/executions/${executionId}/status`,
    token,
    { status, ...body },
    idempotencyKey,
  );
  logger.debug({ executionId, status, action: meta?.action }, "Sent status update");
}

export async function sendComplete(
  executionId: string,
  token: string,
  payload: CompletePayload,
  idempotencyKey?: string,
): Promise<void> {
  await post(`/api/v1/executions/${executionId}/complete`, token, payload, idempotencyKey);
  logger.info({ executionId }, "Sent completion callback");
}
