/**
 * The OpenAI embeddings adapter follows OPENAI_BASE_URL, like the chat
 * adapter. The key registered for "openai" is only ever sent to the endpoint
 * the deployment configured, never to a second host.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// getEnv() caches on first use and some modules read it at import time, so
// the variable has to be set before any import is evaluated.
vi.hoisted(() => {
  process.env.OPENAI_BASE_URL = "https://openrouter.ai/api/v1";
});

import { OpenAIEmbedAdapter } from "../../../../src/integration/llm/adapters/openai-embed.adapter.js";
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

import { createLLMEmbedder } from "../../../../src/integration/llm/embedder.js";

const DIM = 1536;

function okResponse() {
  return {
    ok: true,
    json: async () => ({
      data: [{ embedding: new Array<number>(DIM).fill(0), index: 0 }],
      model: "text-embedding-3-small",
      usage: { prompt_tokens: 1, total_tokens: 1 },
    }),
  } as unknown as Response;
}

describe("OPENAI_BASE_URL — embeddings", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("the embedder built by the factory sends the request, and the key, to the configured base URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock as unknown as typeof fetch;

    const embedder = createLLMEmbedder({ model: "openai/text-embedding-3-small" });
    const res = await embedder.embed({ inputs: ["x"] });

    expect(res.embeddings).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/embeddings");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer test-openrouter-key",
    );
  });

  it("defaults to api.openai.com when no base URL is given", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new OpenAIEmbedAdapter("text-embedding-3-small", DIM, stubPool);
    await adapter.embed({ inputs: ["x"] });

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/embeddings");
  });

  it("ignores a trailing slash in the base URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new OpenAIEmbedAdapter(
      "text-embedding-3-small",
      DIM,
      stubPool,
      30_000,
      "http://127.0.0.1:9/v1/",
    );
    await adapter.embed({ inputs: ["x"] });

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/v1/embeddings");
  });
});
