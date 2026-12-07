/**
 * The closed vocabulary of customer intents. The classifier may return only
 * these values, and the router has a rule for each one. A label outside the
 * list becomes "unknown", which is routed like any other intent.
 */
export const INTENTS = [
  "scheduling",
  "scheduling_confirmation",
  "scheduling_cancellation",
  "scheduling_reschedule",
  "question",
  "complaint",
  "unknown",
] as const;

export type Intent = (typeof INTENTS)[number];

/** What each intent means, as written in the classifier prompt. */
export const INTENT_MEANINGS: Record<Intent, string> = {
  scheduling: "wants to book an appointment",
  scheduling_confirmation: "confirms an appointment or a proposed time",
  scheduling_cancellation: "wants to cancel an appointment",
  scheduling_reschedule: "wants to move an appointment to another time",
  question: "asks for information (opening hours, prices, address, services)",
  complaint: "complains about the service or about a problem",
  unknown: "none of the above",
};

export function normalizeIntent(raw: unknown): Intent {
  if (typeof raw !== "string") return "unknown";
  const label = raw.trim().toLowerCase();
  return (INTENTS as readonly string[]).includes(label) ? (label as Intent) : "unknown";
}
