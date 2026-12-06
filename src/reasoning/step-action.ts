import { extractJsonObject, JsonExtractionError } from "../agents/pipeline/_shared/extract-json.js";

/** What the model decided in one step: call a tool or give the final answer. */
export type StepAction =
  | { kind: "tool"; thinking: string | undefined; toolName: string; toolParams: unknown }
  | { kind: "answer"; thinking: string | undefined; text: string };

/**
 * The reply of a step is not an action the engine can run. The message is
 * shown to the model on a retry, logged and traced, so it never repeats the
 * reply.
 */
export class StepActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StepActionError";
  }
}

const NOT_ONE_OBJECT =
  "The reply was not one complete JSON object. Reply with a single JSON object and nothing after it.";
const NO_ACTION =
  'The JSON object had neither "toolName" nor "text". Reply with one of the two formats.';

/**
 * Reads the step reply the engines ask for: one JSON object with `toolName`
 * (and `toolParams`) or with `text`.
 *
 * The first complete object is the action; what the model wrote after it is
 * ignored. A reply with no complete object (prose included), or with an
 * object that is neither format, throws: the raw reply is never used as an
 * answer.
 */
export function parseStepAction(content: string): StepAction {
  let parsed: Record<string, unknown>;
  try {
    parsed = extractJsonObject<Record<string, unknown>>(content);
  } catch (err) {
    if (err instanceof JsonExtractionError) throw new StepActionError(NOT_ONE_OBJECT);
    throw err;
  }

  const thinking = typeof parsed["thinking"] === "string" ? parsed["thinking"] : undefined;
  const toolName = parsed["toolName"];
  if (typeof toolName === "string" && toolName.length > 0) {
    return { kind: "tool", thinking, toolName, toolParams: parsed["toolParams"] ?? {} };
  }
  const text = parsed["text"];
  if (typeof text === "string") return { kind: "answer", thinking, text };

  throw new StepActionError(NO_ACTION);
}
