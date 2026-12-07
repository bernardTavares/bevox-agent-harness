import type { AgentResponse, Observation } from "./engine.js";

/** Tools whose output ends a run: a reply to the customer or a human handoff. */
const STOP_TOOL_NAMES = new Set(["send-message", "request-human"]);

export type FinalAnswer =
  | { kind: "answer"; text: string }
  | { kind: "handoff"; reason: string; teamId: number | null }
  | { kind: "none" };

interface StopToolPayload {
  message?: unknown;
  handoff?: unknown;
  reason?: unknown;
  team_id?: unknown;
  proposal?: { params?: { message?: unknown } };
}

function isStopObservation(observation: Observation): boolean {
  const { toolName } = observation.raw;
  return (
    observation.stopSignal === true || (toolName !== undefined && STOP_TOOL_NAMES.has(toolName))
  );
}

/**
 * Decides what a finished run produced for the customer. Only text the model
 * wrote as a reply counts: the message of a send-message (executed or
 * proposed) or a final plain-text answer. Raw tool output, error text or
 * nothing resolve to "none", which the handler reports as `failed`.
 *
 * The deciding observation is the last stop tool (send-message,
 * request-human, or any observation flagged `stopSignal`) and, when there is
 * none, the last observation of the run.
 */
export function resolveFinalAnswer(observations: Observation[]): FinalAnswer {
  const stop = [...observations].reverse().find(isStopObservation);
  const final = stop ?? observations[observations.length - 1];
  if (final === undefined || !final.success) return { kind: "none" };

  const output = final.raw.toolOutput;
  if (output === null || typeof output !== "object") return { kind: "none" };

  if (final.raw.toolName === undefined) {
    const text = (output as { text?: unknown }).text;
    return typeof text === "string" && text.trim().length > 0
      ? { kind: "answer", text }
      : { kind: "none" };
  }

  if (!isStopObservation(final)) return { kind: "none" };

  // Tools return the full ToolResult `{success, data}`; legacy mocks return
  // the payload unwrapped.
  const payload = ((output as { data?: unknown }).data ?? output) as StopToolPayload;
  if (typeof payload.message === "string" && payload.message.length > 0) {
    return { kind: "answer", text: payload.message };
  }
  if (payload.handoff === true) {
    return {
      kind: "handoff",
      reason: typeof payload.reason === "string" ? payload.reason : "",
      teamId: typeof payload.team_id === "number" ? payload.team_id : null,
    };
  }
  const draft = payload.proposal?.params?.message;
  if (typeof draft === "string" && draft.length > 0) return { kind: "answer", text: draft };
  return { kind: "none" };
}

/** Builds the AgentResponse every engine returns from `synthesize()`. */
export function toAgentResponse(
  final: FinalAnswer,
  observations: Observation[],
  meta: { strategy: AgentResponse["strategy"]; escalated: boolean },
): AgentResponse {
  return {
    answer: final.kind === "answer" ? final.text : "",
    observations,
    totalSteps: observations.length,
    strategy: meta.strategy,
    escalated: meta.escalated,
    retriesUsed: 0,
    outcome: final.kind,
    ...(final.kind === "handoff" ? { handoffReason: final.reason } : {}),
  };
}
