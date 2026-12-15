import { describe, expect, it } from "vitest";

import { KNOWLEDGE_ERROR_MESSAGES } from "../../../../src/knowledge/messages.js";
import { KnowledgeTaskError } from "../../../../src/knowledge/tasks/errors.js";

describe("KnowledgeTaskError", () => {
  it.each(["llm_failed", "llm_invalid_output", "embedding_failed", "store_failed"] as const)(
    "%s: carries the code and the fixed sentence of the code",
    (code) => {
      const error = new KnowledgeTaskError(code);

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe("KnowledgeTaskError");
      expect(error.code).toBe(code);
      expect(error.message).toBe(KNOWLEDGE_ERROR_MESSAGES[code]);
      expect(error.usage).toBeUndefined();
      expect(error.cause).toBeUndefined();
    },
  );

  it("carries what was already spent, and keeps the text of the cause apart", () => {
    const usage = { input_tokens: 10, output_tokens: 5, cost_usd_micros: 4, model: "gpt-4o-mini" };
    const cause = new Error("the provider said: MARKER-PROVIDER-TEXT");

    const error = new KnowledgeTaskError("llm_failed", { usage, cause });

    expect(error.usage).toEqual(usage);
    expect(error.cause).toBe(cause);
    // What BullMQ keeps of a failed job is the message and the stack.
    expect(error.message).not.toContain("MARKER-PROVIDER-TEXT");
    expect(error.stack ?? "").not.toContain("MARKER-PROVIDER-TEXT");
  });
});
