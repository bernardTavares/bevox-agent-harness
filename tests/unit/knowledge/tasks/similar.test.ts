import { describe, expect, it, vi } from "vitest";

import type { FaqItemContent, FaqItemReader } from "../../../../src/knowledge/faq-index-store.js";
import { KNOWLEDGE_ERROR_MESSAGES } from "../../../../src/knowledge/messages.js";
import { KnowledgeTaskError } from "../../../../src/knowledge/tasks/errors.js";
import {
  SIMILAR_CHUNKS_PER_ITEM,
  findSimilarItems,
} from "../../../../src/knowledge/tasks/similar.js";
import type { RetrieveOptions, RetrievedChunk, Retriever } from "../../../../src/rag/types.js";

// Made-up ids: the right shape for a UUID and nothing else.
const ORG = "22222222-2222-4222-8222-222222222222";
const ITEM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ITEM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ITEM_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ITEM_D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

let nextChunkId = 1;

function chunk(itemId: unknown, score: number, over: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    chunkId: nextChunkId++,
    documentId: 1,
    content: "a chunk",
    score,
    source: "faq",
    metadata: { item_id: itemId, version_id: "v", sensitive: false, category: null },
    ...over,
  };
}

function item(itemId: string, over: Partial<FaqItemContent> = {}): FaqItemContent {
  return {
    itemId,
    question: `Question of ${itemId.slice(0, 1)}?`,
    content: `Question of ${itemId.slice(0, 1)}?\nAnswer of ${itemId.slice(0, 1)}.`,
    sensitive: false,
    versionId: "v",
    ...over,
  };
}

function setup(chunks: RetrievedChunk[], items: FaqItemContent[]) {
  const retrieve = vi.fn<Retriever["retrieve"]>(async (_opts: RetrieveOptions) => chunks);
  const readItems = vi.fn<FaqItemReader["readItems"]>(async (_organizationId, itemIds) =>
    // In another order than asked, as a database may answer.
    items.filter((candidate) => itemIds.includes(candidate.itemId)).reverse(),
  );
  return { deps: { retriever: { retrieve }, store: { readItems } }, retrieve, readItems };
}

describe("findSimilarItems", () => {
  it("searches the copy of the organization, source faq, with no minimum score", async () => {
    const { deps, retrieve } = setup([], []);

    await findSimilarItems(deps, { organizationId: ORG, text: "opening hours", limit: 5 });

    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledWith({
      query: "opening hours",
      organizationId: ORG,
      source: "faq",
      topK: 5 * SIMILAR_CHUNKS_PER_ITEM,
    });
    expect(retrieve.mock.calls[0]?.[0]).not.toHaveProperty("minScore");
  });

  it("returns the distinct items, best first, with what the copy holds of each", async () => {
    const { deps, readItems } = setup(
      [
        chunk(ITEM_B, 0.9),
        chunk(ITEM_A, 0.8),
        chunk(ITEM_B, 0.7),
        chunk(ITEM_C, 0.2),
        chunk(ITEM_A, 0.1),
      ],
      [item(ITEM_A), item(ITEM_B, { sensitive: true }), item(ITEM_C)],
    );

    const found = await findSimilarItems(deps, { organizationId: ORG, text: "hours", limit: 5 });

    expect(found).toEqual([
      { ...item(ITEM_B, { sensitive: true }), score: 0.9 },
      { ...item(ITEM_A), score: 0.8 },
      // A low score still counts: there is no minimum.
      { ...item(ITEM_C), score: 0.2 },
    ]);
    // The documents are read once, by the organization of the request.
    expect(readItems).toHaveBeenCalledTimes(1);
    expect(readItems).toHaveBeenCalledWith(ORG, [ITEM_B, ITEM_A, ITEM_C]);
  });

  it("ranks an item by its best chunk, whatever the order the chunks came in", async () => {
    const { deps } = setup(
      [chunk(ITEM_A, 0.3), chunk(ITEM_B, 0.5), chunk(ITEM_A, 0.95)],
      [item(ITEM_A), item(ITEM_B)],
    );

    const found = await findSimilarItems(deps, { organizationId: ORG, text: "hours", limit: 5 });

    expect(found.map((f) => [f.itemId, f.score])).toEqual([
      [ITEM_A, 0.95],
      [ITEM_B, 0.5],
    ]);
  });

  it("returns up to the number asked for, the best ones", async () => {
    const { deps, readItems } = setup(
      [chunk(ITEM_A, 0.9), chunk(ITEM_B, 0.8), chunk(ITEM_C, 0.7), chunk(ITEM_D, 0.6)],
      [item(ITEM_A), item(ITEM_B), item(ITEM_C), item(ITEM_D)],
    );

    const found = await findSimilarItems(deps, { organizationId: ORG, text: "hours", limit: 2 });

    expect(found.map((f) => f.itemId)).toEqual([ITEM_A, ITEM_B]);
    expect(readItems).toHaveBeenCalledWith(ORG, [ITEM_A, ITEM_B]);
  });

  it("leaves out the item it is told to, and still returns the number asked for", async () => {
    const { deps, retrieve, readItems } = setup(
      [chunk(ITEM_A, 0.99), chunk(ITEM_B, 0.8), chunk(ITEM_A, 0.7), chunk(ITEM_C, 0.6)],
      [item(ITEM_A), item(ITEM_B), item(ITEM_C)],
    );

    const found = await findSimilarItems(deps, {
      organizationId: ORG,
      text: "hours",
      limit: 2,
      excludeItemId: ITEM_A.toUpperCase(),
    });

    expect(found.map((f) => f.itemId)).toEqual([ITEM_B, ITEM_C]);
    // One more item's worth of chunks: the item itself is likely the best match.
    expect(retrieve.mock.calls[0]?.[0].topK).toBe(3 * SIMILAR_CHUNKS_PER_ITEM);
    expect(readItems).toHaveBeenCalledWith(ORG, [ITEM_B, ITEM_C]);
  });

  it("only counts an item the copy still holds with chunks: a deleted one is left out", async () => {
    // The search saw chunks of B, and B was deleted before its document was read.
    const { deps } = setup(
      [chunk(ITEM_A, 0.9), chunk(ITEM_B, 0.8), chunk(ITEM_C, 0.7)],
      [item(ITEM_A), item(ITEM_C)],
    );

    const found = await findSimilarItems(deps, { organizationId: ORG, text: "hours", limit: 5 });

    expect(found.map((f) => f.itemId)).toEqual([ITEM_A, ITEM_C]);
  });

  it.each([
    ["no item id (a document ingested by hand)", chunk(undefined, 0.99, { metadata: {} })],
    ["an item id that is not a UUID", chunk("old-faq.md", 0.99)],
    ["an item id that is not text", chunk(7, 0.99)],
    ["another source", chunk(ITEM_D, 0.99, { source: "kb-product" })],
  ])("ignores a chunk with %s", async (_label, odd) => {
    const { deps, readItems } = setup([odd, chunk(ITEM_A, 0.5)], [item(ITEM_A), item(ITEM_D)]);

    const found = await findSimilarItems(deps, { organizationId: ORG, text: "hours", limit: 5 });

    expect(found.map((f) => f.itemId)).toEqual([ITEM_A]);
    expect(readItems).toHaveBeenCalledWith(ORG, [ITEM_A]);
  });

  it("finds nothing, and reads nothing, when the search returns no item", async () => {
    const { deps, readItems } = setup([], [item(ITEM_A)]);

    expect(await findSimilarItems(deps, { organizationId: ORG, text: "hours", limit: 5 })).toEqual(
      [],
    );
    expect(readItems).not.toHaveBeenCalled();
  });

  it.each([
    ["a blank text", { text: "  \n", limit: 5 }],
    ["a limit of zero", { text: "hours", limit: 0 }],
  ])("%s: searches nothing", async (_label, query) => {
    const { deps, retrieve, readItems } = setup([chunk(ITEM_A, 0.9)], [item(ITEM_A)]);

    expect(await findSimilarItems(deps, { organizationId: ORG, ...query })).toEqual([]);
    expect(retrieve).not.toHaveBeenCalled();
    expect(readItems).not.toHaveBeenCalled();
  });

  it("a search that fails is an embedding_failed, with the provider's text kept apart", async () => {
    const { deps, retrieve, readItems } = setup([], []);
    const boom = new Error("provider said: MARKER-PROVIDER-TEXT");
    retrieve.mockRejectedValueOnce(boom);

    const error = await findSimilarItems(deps, {
      organizationId: ORG,
      text: "hours",
      limit: 5,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(KnowledgeTaskError);
    expect((error as KnowledgeTaskError).code).toBe("embedding_failed");
    expect((error as KnowledgeTaskError).message).toBe(KNOWLEDGE_ERROR_MESSAGES.embedding_failed);
    expect((error as KnowledgeTaskError).cause).toBe(boom);
    expect((error as KnowledgeTaskError).usage).toBeUndefined();
    expect(readItems).not.toHaveBeenCalled();
  });

  it("documents that cannot be read are a store_failed, with the database's text kept apart", async () => {
    const { deps, readItems } = setup([chunk(ITEM_A, 0.9)], [item(ITEM_A)]);
    const boom = new Error("database said: MARKER-DATABASE-TEXT");
    readItems.mockRejectedValueOnce(boom);

    const error = await findSimilarItems(deps, {
      organizationId: ORG,
      text: "hours",
      limit: 5,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(KnowledgeTaskError);
    expect((error as KnowledgeTaskError).code).toBe("store_failed");
    expect((error as KnowledgeTaskError).message).toBe(KNOWLEDGE_ERROR_MESSAGES.store_failed);
    expect((error as KnowledgeTaskError).cause).toBe(boom);
  });
});
