import type { ConversationMessage } from "./execution-context.js";

/**
 * One message of the dispatched conversation.
 *
 * - `user`: something the customer said.
 * - `assistant`: a reply sent to the customer.
 * - `system`: a conversation event recorded by the backend (handed to the
 *   human team, returned to the AI). Not something anybody said.
 */
export interface ConversationTurn {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface ConversationSplit {
  /** What was already handled, in order. Context for the model. */
  history: ConversationTurn[];
  /** The customer messages still waiting for an answer. */
  pending: ConversationTurn[];
}

const LABELS: Record<ConversationTurn["role"], string> = {
  user: "customer",
  assistant: "assistant",
  system: "event",
};

const HISTORY_HEADER =
  "Conversation so far, oldest first. These messages are context: they were already handled.";

export function toTurns(messages: readonly ConversationMessage[]): ConversationTurn[] {
  return messages.map((message) => ({
    role: message.role ?? (message.direction === "incoming" ? "user" : "assistant"),
    content: message.content,
  }));
}

/**
 * Separates what the customer is waiting an answer for from what was already
 * handled. Pending are the customer messages after the last reply or event.
 * When the conversation ends with a reply or an event (a re-dispatch asked by
 * the staff, for example), pending is the last run of customer messages.
 */
export function splitConversation(turns: readonly ConversationTurn[]): ConversationSplit {
  let end = turns.length;
  while (end > 0 && turns[end - 1]?.role !== "user") end--;
  let start = end;
  while (start > 0 && turns[start - 1]?.role === "user") start--;
  return {
    history: [...turns.slice(0, start), ...turns.slice(end)],
    pending: turns.slice(start, end),
  };
}

/**
 * One line per message, labelled by who spoke. The following lines of a
 * message are indented, so the text of a message cannot pass for another line.
 */
export function renderTurns(turns: readonly ConversationTurn[]): string {
  return turns
    .map((turn) => `- ${LABELS[turn.role]}: ${turn.content.split("\n").join("\n  ")}`)
    .join("\n");
}

/** The conversation as the surface agent reads it: the history, then what to answer. */
export function renderConversation(turns: readonly ConversationTurn[]): string {
  const { history, pending } = splitConversation(turns);
  const blocks: string[] = [];
  if (history.length > 0) {
    blocks.push(`${HISTORY_HEADER}\n${renderTurns(history)}`);
  }
  if (pending.length > 0) {
    const header =
      pending.length === 1
        ? "New customer message to answer now:"
        : "New customer messages to answer now:";
    blocks.push(`${header}\n${renderTurns(pending)}`);
  }
  return blocks.join("\n\n");
}
