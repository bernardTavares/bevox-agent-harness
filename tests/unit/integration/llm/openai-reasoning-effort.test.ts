/**
 * Reasoning effort on the OpenAI-protocol adapter. The native endpoint takes
 * `reasoning_effort`; an OpenAI-compatible router takes a `reasoning` object.
 * With no effort requested the body is the one the adapter always sent.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenAIAdapter } from "../../../../src/integration/llm/adapters/openai.adapter.js";
import { CredentialPool } from "../../../../src/integration/llm/credential-pool.js";

function okResponse() {
  return {
    ok: true,
    json: async () => ({
      id: "1",
      model: "m",
      choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  } as unknown as Response;
}

function pool(): CredentialPool {
  const p = new CredentialPool();
  p.register("openai", ["test-key"]);
  return p;
}

async function bodySentBy(
  adapter: OpenAIAdapter,
  effort?: "none" | "low" | "high",
): Promise<Record<string, unknown>> {
  const fetchMock = vi.fn().mockResolvedValue(okResponse());
  global.fetch = fetchMock as unknown as typeof fetch;
  await adapter.complete({
    messages: [{ role: "user", content: "x" }],
    ...(effort ? { reasoningEffort: effort } : {}),
  });
  const init = fetchMock.mock.calls[0]![1] as RequestInit;
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

describe("OpenAIAdapter — reasoning effort", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("sends reasoning_effort to the native endpoint", async () => {
    const body = await bodySentBy(new OpenAIAdapter("some-model", pool()), "low");
    expect(body["reasoning_effort"]).toBe("low");
    expect(body).not.toHaveProperty("reasoning");
  });

  it("sends a reasoning object to an OpenAI-compatible endpoint", async () => {
    const adapter = new OpenAIAdapter(
      "vendor/some-model",
      pool(),
      30_000,
      "https://openrouter.ai/api/v1",
    );
    const body = await bodySentBy(adapter, "none");
    expect(body["reasoning"]).toEqual({ effort: "none" });
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("sends neither when no effort is requested", async () => {
    const adapter = new OpenAIAdapter(
      "vendor/some-model",
      pool(),
      30_000,
      "https://openrouter.ai/api/v1",
    );
    const body = await bodySentBy(adapter);
    expect(body).not.toHaveProperty("reasoning");
    expect(body).not.toHaveProperty("reasoning_effort");
  });
});
