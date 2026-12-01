/**
 * Contract test — pins the harness runtime to `openapi/agent-harness-v1.yaml`
 * on the points where the backend ↔ harness flow broke end to end
 * (fix/e2e-harness-contract):
 *
 *  - `messages[]`: `ConversationMessage` is `{role, content}` and does not
 *    forbid extra keys. bevox-backend sends `message_id` as an OPAQUE native
 *    channel id (WhatsApp `wamid.…`), never a UUID; the harness must accept
 *    and preserve it.
 *
 * The YAML is the source of truth: each assertion reads it first, then checks
 * the runtime against it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import yaml from "js-yaml";
import { describe, expect, it } from "vitest";

import { parseExecutionPayload } from "../../../src/runtime/execution-handler.js";

type Schema = {
  type?: string;
  required?: string[];
  additionalProperties?: boolean | object;
  properties?: Record<string, Schema>;
  items?: Schema | { $ref: string };
  maxItems?: number;
};

const SPEC_PATH = fileURLToPath(new URL("../../../openapi/agent-harness-v1.yaml", import.meta.url));
const spec = yaml.load(readFileSync(SPEC_PATH, "utf8")) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Schema> };
};

const WAMID = "wamid.HBgNNTUxMTk4ODg4Nzc3NxUCABIYFjNFQjBGNDY4QzJBRTE5NkU5RDcwOEEA";

/** A dispatch payload shaped exactly like bevox-backend's `dispatchExecution`. */
function backendDispatchPayload() {
  return {
    execution_id: "019acd2e-7c3a-7e6f-9a21-3f8c2d4e6b10",
    execution_token: "a".repeat(64),
    callback_base_url: "http://bevox-backend:3000",
    organization_id: "019acd2e-4d5e-7f70-8192-a3b4c5d6e7f8",
    execution_mode: "manual_assisted",
    conversation: {
      id: "019acd2e-0000-7000-8000-000000000001",
      channel_account_id: "019acd2e-0000-7000-8000-000000000002",
    },
    messages: [
      { role: "user", content: "Oi, tem horário amanhã?", message_id: WAMID },
      { role: "assistant", content: "Tenho às 14h.", message_id: "wamid.out.2" },
    ],
    context: { timezone: "America/Sao_Paulo", locale: "pt-BR" },
    agent_config: { default_model: "openai/gpt-4o-mini", system_prompt: "x" },
    skills: [],
    deadline_ms: 1_900_000_000_000,
  };
}

describe("contract: messages[] (components.schemas.ConversationMessage)", () => {
  const message = spec.components.schemas["ConversationMessage"]!;

  it("the spec defines a message as {role, content} and does not forbid extra keys", () => {
    expect(message.required).toEqual(["role", "content"]);
    expect(message.properties?.["message_id"]).toBeUndefined();
    expect(message.additionalProperties).not.toBe(false);
  });

  it("accepts a backend dispatch whose message_id is a native wamid and preserves it", () => {
    const parsed = parseExecutionPayload(backendDispatchPayload());
    expect(parsed.messages).toHaveLength(2);
    expect((parsed.messages[0] as Record<string, unknown>)["message_id"]).toBe(WAMID);
  });
});
