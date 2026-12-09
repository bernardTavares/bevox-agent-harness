/**
 * What a trace step may carry.
 *
 * Tool parameters and tool results can hold personal data and secrets. Before
 * they leave the harness in a trace step (`TraceEntry.input` / `.output` of
 * `openapi/agent-harness-v1.yaml`), they are masked by field name and cut to a
 * small size. These functions are pure: no I/O, no state, the input is never
 * mutated.
 *
 * Sensitive field names come from the pino redaction lists
 * (`src/security/redactors.ts`), so the logs and the traces share one source.
 *
 * Masking happens while walking, field by field, before any string is cut and
 * before the JSON preview is taken, so a preview never shows a masked value.
 *
 * Inputs are expected to be JSON-like. An exotic object whose getter (or Proxy
 * trap) throws makes these functions throw: the caller wraps the call.
 */

import { isSensitiveFieldName } from "../security/redactors.js";

/** `summary` sends masked, capped content; `none` sends no input or output. */
export type TraceContentMode = "summary" | "none";

/** Replaces the value of every sensitive field. */
export const REDACTED = "[REDACTED]";
/** Replaces any value nested deeper than MAX_DEPTH. */
export const TOO_DEEP = "[…]";
/** Replaces a reference back to an object that contains it. */
export const CIRCULAR = "[Circular]";
/**
 * Key added to a summarized object that had more than MAX_FIELDS fields. Its
 * value is the number of fields left out.
 */
export const MORE_FIELDS_KEY = "…";

/** The root is depth 0; a value reached through more than 8 keys or indexes becomes TOO_DEEP. */
export const MAX_DEPTH = 8;
/** Longest string kept by `summarize`, ellipsis included. */
export const MAX_STRING_LENGTH = 500;
/** Fields kept per object by `summarize`. */
export const MAX_FIELDS = 20;
/** Items kept per array by `summarize`. */
export const MAX_ITEMS = 20;
/**
 * Longest JSON text `summarize` returns as is. Above it the truncated form is
 * returned, whose own JSON text is at most 1,931 characters; so the JSON text
 * of any result is at most 2,000 characters.
 */
export const MAX_JSON_LENGTH = 2000;
/**
 * Budget of the preview in the truncated form, ellipsis included, counted as
 * the characters the preview takes once escaped inside a JSON string. The
 * preview is therefore never longer than this, and shorter when the JSON text
 * holds quotes or backslashes that need escaping.
 */
export const MAX_PREVIEW_LENGTH = 1900;

const ELLIPSIS = "…";

/**
 * Values `summarize` produces before the rest become TOO_DEEP. Every value
 * produced adds at least one character to the JSON text, in walk order, so
 * past this budget the text is already longer than MAX_JSON_LENGTH and the
 * preview is fully decided: the budget never changes the result. It only
 * bounds the work on inputs that share references (a DAG of wide arrays).
 */
const SUMMARY_NODE_BUDGET = MAX_JSON_LENGTH + 100;

/** Form returned by `summarize` when the JSON text would be too long. */
export interface TruncatedTraceContent {
  truncated: true;
  preview: string;
}

interface WalkState {
  /** True for `summarize`: apply the size limits and make every value JSON-safe. */
  summary: boolean;
  /** Objects on the current path, to detect cycles. */
  ancestors: Set<object>;
  /** Values produced so far (summary only). */
  nodes: number;
}

/**
 * Cuts `text` to at most `max` characters (UTF-16 code units, as `.length`
 * counts them), ending with an ellipsis when it cut. Never splits a surrogate
 * pair: a character that does not fit whole is dropped whole. Text at or below
 * `max` comes back unchanged.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max < 1) return "";
  let end = max - ELLIPSIS.length;
  if (
    end > 0 &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return text.slice(0, end) + ELLIPSIS;
}

/**
 * Returns a copy of `value` where every field whose name is sensitive holds
 * REDACTED, whatever its value. Walks plain objects and arrays (other objects
 * are copied through their own enumerable fields; a Date is copied). Values
 * deeper than MAX_DEPTH become TOO_DEEP and circular references become
 * CIRCULAR, so it never loops nor overflows the stack. A reference shared
 * without a cycle is copied each time it appears, as JSON.stringify would.
 */
export function maskSensitive(value: unknown): unknown {
  return walk(value, 0, { summary: false, ancestors: new Set(), nodes: 0 });
}

/**
 * What a trace step may carry from `value`.
 *
 * - `none`: always undefined.
 * - `summary`: undefined stays undefined. Otherwise sensitive fields are
 *   masked, strings are cut at MAX_STRING_LENGTH, objects keep MAX_FIELDS
 *   fields (plus MORE_FIELDS_KEY holding the count left out), arrays keep
 *   MAX_ITEMS items (plus a last string item "… +N items"). Values JSON cannot
 *   carry become labels ("[Function]", "[Symbol]", a bigint's decimal text) or
 *   null (non-finite numbers, invalid dates, undefined array items); undefined
 *   fields are dropped. If the JSON text is still longer than MAX_JSON_LENGTH,
 *   returns `{ truncated: true, preview }`, the preview being the start of that
 *   text (see MAX_PREVIEW_LENGTH).
 *
 * The result always survives `JSON.stringify` and `JSON.parse`, and its JSON
 * text is never longer than MAX_JSON_LENGTH characters.
 */
export function summarize(value: unknown, mode: TraceContentMode): unknown {
  if (mode === "none" || value === undefined) return undefined;
  const result = walk(value, 0, { summary: true, ancestors: new Set(), nodes: 0 });
  // Safe: the walk produced only plain objects, arrays, strings, finite
  // numbers, booleans and null, with no cycle.
  const json = JSON.stringify(result);
  if (json.length <= MAX_JSON_LENGTH) return result;
  const truncated: TruncatedTraceContent = { truncated: true, preview: previewOf(json) };
  return truncated;
}

function walk(value: unknown, depth: number, state: WalkState): unknown {
  if (state.summary) {
    state.nodes += 1;
    if (state.nodes > SUMMARY_NODE_BUDGET) return TOO_DEEP;
  }
  if (depth > MAX_DEPTH) return TOO_DEEP;
  if (value === null || typeof value !== "object") {
    return state.summary ? summarizeLeaf(value) : value;
  }
  if (state.ancestors.has(value)) return CIRCULAR;
  if (value instanceof Date) {
    if (!state.summary) return new Date(value.getTime());
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  state.ancestors.add(value);
  try {
    return Array.isArray(value)
      ? walkArray(value, depth, state)
      : walkObject(value as Record<string, unknown>, depth, state);
  } finally {
    state.ancestors.delete(value);
  }
}

function walkArray(value: readonly unknown[], depth: number, state: WalkState): unknown[] {
  const kept = state.summary ? Math.min(value.length, MAX_ITEMS) : value.length;
  const out: unknown[] = new Array<unknown>(kept);
  for (let i = 0; i < kept; i++) {
    const item = walk(value[i], depth + 1, state);
    // JSON writes an undefined array item as null; say so explicitly.
    out[i] = state.summary && item === undefined ? null : item;
  }
  if (kept < value.length) out.push(`${ELLIPSIS} +${value.length - kept} items`);
  return out;
}

function walkObject(
  value: Record<string, unknown>,
  depth: number,
  state: WalkState,
): Record<string, unknown> {
  const keys = Object.keys(value);
  const kept = state.summary ? Math.min(keys.length, MAX_FIELDS) : keys.length;
  const out: Record<string, unknown> = {};
  for (let i = 0; i < kept; i++) {
    const key = keys[i];
    const child = value[key];
    if (isSensitiveFieldName(key)) {
      setField(out, key, REDACTED);
      continue;
    }
    // JSON drops an undefined field; skipping it here also keeps the summary
    // node budget exact (every walked value adds text).
    if (state.summary && child === undefined) continue;
    setField(out, key, walk(child, depth + 1, state));
  }
  if (kept < keys.length) setField(out, MORE_FIELDS_KEY, keys.length - kept);
  return out;
}

/** Plain assignment, except for `__proto__`, which must stay an own field. */
function setField(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function summarizeLeaf(value: unknown): unknown {
  switch (typeof value) {
    case "string":
      return cutText(value, MAX_STRING_LENGTH);
    case "number":
      return Number.isFinite(value) ? value : null;
    case "bigint":
      return cutText(value.toString(), MAX_STRING_LENGTH);
    case "function":
      return "[Function]";
    case "symbol":
      return "[Symbol]";
    default:
      // boolean, null, undefined
      return value;
  }
}

/**
 * The start of `json`, cut at a whole character, with an ellipsis, such that
 * the preview takes at most MAX_PREVIEW_LENGTH characters once escaped inside
 * a JSON string.
 */
function previewOf(json: string): string {
  const budget = MAX_PREVIEW_LENGTH - ELLIPSIS.length;
  let used = 0;
  let end = 0;
  // for..of walks code points, so a surrogate pair is kept or dropped whole.
  for (const ch of json) {
    const cost = escapedLength(ch);
    if (used + cost > budget) break;
    used += cost;
    end += ch.length;
  }
  return json.slice(0, end) + ELLIPSIS;
}

/** Characters `ch` takes inside a JSON string. */
function escapedLength(ch: string): number {
  if (ch === '"' || ch === "\\") return 2;
  if (ch.length === 1) {
    const code = ch.charCodeAt(0);
    // Control characters and lone surrogates are written as \uXXXX (or a
    // two-character escape, which this bound covers).
    if (code < 0x20 || isHighSurrogate(code) || isLowSurrogate(code)) return 6;
  }
  return ch.length;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
