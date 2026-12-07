import { describe, expect, it, vi } from "vitest";

import {
  KNOWLEDGE_QUERY_MAX_CHARS,
  consultKnowledge,
  renderKnowledgeBlock,
} from "../../../../src/agents/profile/knowledge-consult.js";
import type { KnowledgePolicy } from "../../../../src/agents/profile/resolve.js";
import type { RetrievedChunk, Retriever } from "../../../../src/rag/types.js";

const ORGANIZATION = "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b";

function policy(over: Partial<KnowledgePolicy> = {}): KnowledgePolicy {
  return {
    mode: "auto",
    intents: ["question"],
    topK: undefined,
    minScore: undefined,
    maxTokens: 1000,
    onNoMatch: "handoff",
    ...over,
  };
}

function chunk(over: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    chunkId: 7,
    documentId: 3,
    content: "We open at 10am, Monday to Saturday.",
    score: 0.9,
    source: "faq",
    title: "Opening hours",
    metadata: {},
    ...over,
  };
}

function retrieverWith(
  chunks: RetrievedChunk[],
): Retriever & { retrieve: ReturnType<typeof vi.fn> } {
  return { retrieve: vi.fn().mockResolvedValue(chunks) };
}

const TURNS = [
  { role: "user" as const, content: "hi" },
  { role: "assistant" as const, content: "Hello! How can I help?" },
  { role: "user" as const, content: "what time do you open?" },
  { role: "user" as const, content: "and on Saturdays?" },
];

function consult(over: Partial<Parameters<typeof consultKnowledge>[0]> = {}) {
  return consultKnowledge({
    policy: policy(),
    intent: "question",
    turns: TURNS,
    organizationId: ORGANIZATION,
    retriever: retrieverWith([chunk()]),
    defaults: { topK: 5, minScore: 0.5 },
    ...over,
  });
}

describe("consultKnowledge", () => {
  it("is skipped, without touching the retriever, when the model decides (mode tool)", async () => {
    const retriever = retrieverWith([chunk()]);
    expect(await consult({ policy: policy({ mode: "tool" }), retriever })).toEqual({
      status: "skipped",
    });
    expect(retriever.retrieve).not.toHaveBeenCalled();
  });

  it("is skipped for an intent the profile does not list", async () => {
    const retriever = retrieverWith([chunk()]);
    expect(await consult({ intent: "unknown", retriever })).toEqual({ status: "skipped" });
    expect(retriever.retrieve).not.toHaveBeenCalled();
  });

  it("runs for every intent when the profile lists none", async () => {
    const result = await consult({ intent: "unknown", policy: policy({ intents: undefined }) });
    expect(result.status).toBe("found");
  });

  it("searches the organization's faq with the customer messages still unanswered", async () => {
    const retriever = retrieverWith([chunk()]);
    await consult({ retriever });
    expect(retriever.retrieve).toHaveBeenCalledWith({
      query: "what time do you open?\nand on Saturdays?",
      organizationId: ORGANIZATION,
      source: "faq",
      topK: 5,
      minScore: 0.5,
    });
  });

  it("uses the profile's limits over the process defaults", async () => {
    const retriever = retrieverWith([chunk()]);
    await consult({ retriever, policy: policy({ topK: 2, minScore: 0.8 }) });
    expect(retriever.retrieve).toHaveBeenCalledWith(
      expect.objectContaining({ topK: 2, minScore: 0.8 }),
    );
  });

  it("cuts the query at the character limit", async () => {
    const retriever = retrieverWith([chunk()]);
    await consult({ retriever, turns: [{ role: "user", content: "a".repeat(3000) }] });
    const sent = retriever.retrieve.mock.calls[0]?.[0] as { query: string };
    expect(sent.query).toHaveLength(KNOWLEDGE_QUERY_MAX_CHARS);
  });

  it("is skipped when there is no customer message to search with", async () => {
    expect(await consult({ turns: [{ role: "assistant", content: "Hello!" }] })).toEqual({
      status: "skipped",
    });
  });

  it("returns the excerpts by score and the block for the prompt", async () => {
    const result = await consult({
      retriever: retrieverWith([
        chunk({ chunkId: 8, documentId: 4, score: 0.6, title: "Parking", content: "Street only." }),
        chunk(),
      ]),
    });
    if (result.status !== "found") throw new Error("expected excerpts");
    expect(result.excerpts.map((e) => [e.documentId, e.chunkId, e.score])).toEqual([
      [3, 7, 0.9],
      [4, 8, 0.6],
    ]);
    expect(result.block).toBe(renderKnowledgeBlock(result.excerpts));
    expect(result.block).toContain("[1] Opening hours\nWe open at 10am, Monday to Saturday.");
    expect(result.block).toContain("[2] Parking\nStreet only.");
  });

  it("drops what is below the score, even if the retriever returned it", async () => {
    expect(await consult({ retriever: retrieverWith([chunk({ score: 0.3 })]) })).toEqual({
      status: "none",
    });
  });

  it("reports none when nothing comes back", async () => {
    expect(await consult({ retriever: retrieverWith([]) })).toEqual({ status: "none" });
  });

  it("reports unavailable when retrieval is not enabled in the process", async () => {
    expect(await consult({ retriever: undefined })).toEqual({
      status: "unavailable",
      reason: "retrieval is not enabled in this process",
    });
  });

  it("reports unavailable, with the cause, when the search fails", async () => {
    const retriever = { retrieve: vi.fn().mockRejectedValue(new Error("connection refused")) };
    expect(await consult({ retriever })).toEqual({
      status: "unavailable",
      reason: "connection refused",
    });
  });

  it("leaves out an excerpt that does not fit in the budget and keeps the ones that do", async () => {
    const big = chunk({ chunkId: 1, score: 0.95, title: "Long", content: "word ".repeat(2000) });
    const small = chunk({ chunkId: 2, score: 0.7, title: "Short", content: "Yes." });
    const result = await consult({
      retriever: retrieverWith([big, small]),
      policy: policy({ maxTokens: 100 }),
    });
    if (result.status !== "found") throw new Error("expected excerpts");
    expect(result.excerpts.map((e) => e.chunkId)).toEqual([2]);
  });

  it("cuts the best excerpt to the budget when not even it fits", async () => {
    const big = chunk({ chunkId: 1, score: 0.95, title: "Long", content: "word ".repeat(2000) });
    const result = await consult({
      retriever: retrieverWith([big]),
      policy: policy({ maxTokens: 100 }),
    });
    if (result.status !== "found") throw new Error("expected excerpts");
    expect(result.excerpts).toHaveLength(1);
    expect(result.excerpts[0]?.content.length).toBeLessThan(big.content.length);
    expect(result.excerpts[0]?.content.length).toBeGreaterThan(0);
  });
});

describe("renderKnowledgeBlock", () => {
  it("numbers the excerpts and leaves the title out when there is none", () => {
    const block = renderKnowledgeBlock([
      { documentId: 1, chunkId: 1, score: 0.9, title: undefined, content: "No title here." },
    ]);
    expect(block.split("\n\n")).toEqual([
      "Knowledge base excerpts retrieved for the customer's message, most relevant first. Use them as the source for facts.",
      "[1]\nNo title here.",
    ]);
  });
});
