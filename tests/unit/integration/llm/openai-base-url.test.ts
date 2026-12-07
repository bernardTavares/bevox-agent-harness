/**
 * OPENAI_BASE_URL — the OpenAI adapter speaks the OpenAI chat-completions
 * protocol to a configurable base URL (default: api.openai.com). This is what
 * lets a deployment point the "openai" provider at an OpenAI-compatible
 * endpoint (OpenRouter, a proxy, a local stub) without a new provider.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// getEnv() caches on first use and some modules read it at import time, so
// the variable has to be set before any import is evaluated.
vi.hoisted(() => {
  process.env.OPENAI_BASE_URL = "https://openrouter.ai/api/v1";
});

import { OpenAIAdapter } from "../../../../src/integration/llm/adapters/openai.adapter.js";
import { CredentialPool } from "../../../../src/integration/llm/credential-pool.js";

const stubPool = new CredentialPool();
stubPool.register("openai", ["test-openrouter-key"]);

vi.mock("../../../../src/integration/llm/credential-pool", async () => {
  const actual = await vi.importActual<
    typeof import("../../../../src/integration/llm/credential-pool")
  >("../../../../src/integration/llm/credential-pool");
  return {
    ...actual,
    getCredentialPool: () => stubPool,
  };
});

import { createLLMGateway } from "../../../../src/integration/llm-gateway.js";

function okResponse(content: string) {
  return {
    ok: true,
    json: async () => ({
      id: "1",
      model: "openai/gpt-4o-mini",
      choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  } as unknown as Response;
}

describe("OPENAI_BASE_URL", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("the gateway sends the request to the configured base URL, with the model id that follows the first slash", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse("hi"));
    global.fetch = fetchMock as unknown as typeof fetch;

    const gateway = createLLMGateway({ default_model: "openai/openai/gpt-4o-mini" });
    const res = await gateway.complete({ messages: [{ role: "user", content: "x" }] });

    expect(res.content).toBe("hi");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(JSON.parse(init.body as string).model).toBe("openai/gpt-4o-mini");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer test-openrouter-key",
    );
  });

  it("the adapter defaults to api.openai.com when no base URL is given", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse("hi"));
    global.fetch = fetchMock as unknown as typeof fetch;

    await new OpenAIAdapter("gpt-4o-mini", stubPool).complete({
      messages: [{ role: "user", content: "x" }],
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("a trailing slash in the base URL does not double the separator", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse("hi"));
    global.fetch = fetchMock as unknown as typeof fetch;

    await new OpenAIAdapter("gpt-4o-mini", stubPool, 30_000, "http://127.0.0.1:4010/v1/").complete({
      messages: [{ role: "user", content: "x" }],
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:4010/v1/chat/completions");
  });

  it("streaming uses the same base URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => "boom",
    } as unknown as Response);
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new OpenAIAdapter("gpt-4o-mini", stubPool, 30_000, "http://127.0.0.1:4010/v1");
    const stream = adapter.completeStream({ messages: [{ role: "user", content: "x" }] });
    // The stream throws on the 500; only the URL of the request matters here.
    await stream[Symbol.asyncIterator]()
      .next()
      .catch(() => undefined);

    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:4010/v1/chat/completions");
  });
});
