/**
 * Pino redaction config for PII / secrets.
 *
 * CRITICAL: We deliberately DO NOT redact `messages.*.content` globally.
 * Redacting message content breaks debug visibility of the reasoning engines.
 * Conversation content is redacted only at external egress (callback payload,
 * exported traces) via `callback.payload.messages.*.content`.
 *
 * In DEBUG / TRACE log levels we keep the PII visible for local troubleshooting
 * and redact only tokens / credentials. Production INFO+ runs with the full list.
 */

// Tokens and credentials — always redacted, even in DEBUG.
export const REDACTION_ALWAYS_PATHS: readonly string[] = [
  "execution_token",
  "executionToken",
  "*.execution_token",
  "*.executionToken",
  "*.token",
  "token",
  'req.headers["x-execution-token"]',
  "res.headers.authorization",
  "*.api_key",
  "*.apiKey",
  "api_key",
  "apiKey",
  "*.password",
  "*.secret",
  "*.OPENAI_API_KEY",
  "*.ANTHROPIC_API_KEY",
  "*.GEMINI_API_KEY",
] as const;

// External egress only — conversation content in outbound callbacks/traces.
// We intentionally scope to "callback.payload" so internal pipeline logs
// (which key under "messages") remain visible for debugging.
// These are content paths, not sensitive field names: a field called `content`
// or `response` elsewhere is ordinary, so they stay out of SENSITIVE_FIELD_NAMES.
export const EGRESS_CONTENT_REDACTION_PATHS: readonly string[] = [
  "callback.payload.messages.*.content",
  "callback.payload.response",
] as const;

// Full PII path list — used in INFO+.
export const PII_REDACTION_PATHS: readonly string[] = [
  ...REDACTION_ALWAYS_PATHS,

  // ContactProfile fields (snake_case DB + camelCase TS)
  "*.full_name",
  "*.fullName",
  "*.preferred_name",
  "*.preferredName",
  "*.document_number",
  "*.documentNumber",
  "*.phone",
  "*.email",
  "*.address",
  "*.birth_date",
  "*.birthDate",

  // Legacy / callback aliases (defensive)
  "*.customer_name",
  "*.customer_phone",
  "*.customer_email",

  // Conversation content at external egress — always the last entries.
  ...EGRESS_CONTENT_REDACTION_PATHS,
] as const;

export interface RedactionConfig {
  paths: string[];
  censor: string;
  remove: boolean;
}

export function buildRedactionConfig(logLevel: string): RedactionConfig {
  const isDebug = logLevel === "debug" || logLevel === "trace";
  return {
    paths: [...(isDebug ? REDACTION_ALWAYS_PATHS : PII_REDACTION_PATHS)],
    censor: "[REDACTED]",
    remove: false,
  };
}

// ---------------------------------------------------------------------------
// Sensitive field names — derived from the pino paths above, so the log lists
// stay the single source: a path added there also protects exported traces.
// ---------------------------------------------------------------------------

const DOTTED_LAST_SEGMENT = /(?:^|\.)([A-Za-z0-9_$-]+)$/;
const BRACKET_LAST_SEGMENT = /\[\s*(["'])([^"'\]]+)\1\s*\]$/;

/**
 * The field name a pino redaction path ends in: the last segment, without
 * wildcards. Reads the dotted form (`*.apiKey` gives `apiKey`) and the bracket
 * form (`req.headers["x-execution-token"]` gives `x-execution-token`).
 * Returns undefined for a path it cannot read (a trailing `*`, an index).
 */
export function fieldNameFromRedactionPath(path: string): string | undefined {
  const bracket = BRACKET_LAST_SEGMENT.exec(path);
  if (bracket) return bracket[2];
  const dotted = DOTTED_LAST_SEGMENT.exec(path);
  return dotted ? dotted[1] : undefined;
}

/** Field names, as written in the redaction paths, that are masked wherever they appear. */
export const SENSITIVE_FIELD_NAMES: ReadonlySet<string> = new Set(
  PII_REDACTION_PATHS.filter((path) => !EGRESS_CONTENT_REDACTION_PATHS.includes(path))
    .map(fieldNameFromRedactionPath)
    .filter((name): name is string => name !== undefined),
);

/** Lower-case and drop `_` and `-`, so snake_case, camelCase and kebab-case compare equal. */
function normalizeFieldName(name: string): string {
  return name.toLowerCase().replace(/[_-]/g, "");
}

const NORMALIZED_SENSITIVE_NAMES: ReadonlySet<string> = new Set(
  [...SENSITIVE_FIELD_NAMES].map(normalizeFieldName),
);

/**
 * True when the WHOLE field name is sensitive, ignoring case and the
 * snake/camel/kebab spelling: `token` and `Api-Key` are, `prompt_tokens` is not.
 */
export function isSensitiveFieldName(name: string): boolean {
  return NORMALIZED_SENSITIVE_NAMES.has(normalizeFieldName(name));
}
