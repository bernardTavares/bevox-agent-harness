import { describe, expect, it } from "vitest";

import { describeTools } from "../../../src/reasoning/tool-prompt.js";
import type { ToolDefinition } from "../../../src/tools/types.js";

function tool(name: string, description: string, parameters: Record<string, unknown>): ToolDefinition {
  return {
    name,
    description,
    category: "messaging",
    agentType: "surface",
    parameters,
    execute: async () => ({ success: true }),
  };
}

const reasonSchema = {
  type: "object",
  required: ["reason"],
  properties: { reason: { type: "string" } },
};
const messageSchema = {
  type: "object",
  required: ["message"],
  properties: { message: { type: "string" } },
};

describe("describeTools", () => {
  it("lists each tool with its description and the schema of its parameters", () => {
    const text = describeTools([
      tool("request-human", "Transfer to a person.", reasonSchema),
      tool("send-message", "Reply to the customer.", messageSchema),
    ]);
    expect(text).toBe(
      [
        "- request-human: Transfer to a person.",
        `  toolParams (JSON Schema): ${JSON.stringify(reasonSchema)}`,
        "- send-message: Reply to the customer.",
        `  toolParams (JSON Schema): ${JSON.stringify(messageSchema)}`,
      ].join("\n"),
    );
  });

  it("keeps the schema right under a description that ends with a line break", () => {
    const text = describeTools([tool("search-faq", "Search the FAQ.\n", reasonSchema)]);
    expect(text).toBe(
      `- search-faq: Search the FAQ.\n  toolParams (JSON Schema): ${JSON.stringify(reasonSchema)}`,
    );
  });

  it("is empty when there are no tools", () => {
    expect(describeTools([])).toBe("");
  });
});
