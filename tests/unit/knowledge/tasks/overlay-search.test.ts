import { describe, expect, it } from "vitest";

import { itemContent } from "../../../../src/knowledge/indexer.js";
import type { AiEvaluateChange } from "../../../../src/knowledge/messages.js";
import { KnowledgeTaskError } from "../../../../src/knowledge/tasks/errors.js";
import { OverlaySearch, cosineSimilarity } from "../../../../src/knowledge/tasks/overlay-search.js";

import {
  ITEM_A,
  ITEM_B,
  ITEM_C,
  ORG,
  OTHER_ORG,
  UNKNOWN_ITEM,
  makeVectorCopy,
  queryVector,
  scored,
} from "./helpers.js";

// Invented content: no organization, customer or person is real.
const QUERY = "when do you open?";
const VERSION = "44444444-4444-4444-8444-444444444444";

const HOURS = {
  item_id: ITEM_A,
  question: "What are the opening hours?",
  answer: "Monday to Friday, from nine to six.",
};
const PARKING = {
  item_id: ITEM_B,
  question: "Where can I park?",
  answer: "There is a garage next door.",
};
const HOLIDAYS = {
  item_id: ITEM_C,
  question: "Do you open on holidays?",
  answer: "On holidays we open from nine to one.",
};

function change(over: Partial<AiEvaluateChange> = {}): AiEvaluateChange {
  return {
    item_id: ITEM_A,
    version_id: VERSION,
    question: "What are the opening hours?",
    answer: "Monday to Saturday, from nine to six.",
    keywords: [],
    category: null,
    sensitive: false,
    ...over,
  };
}

/** A copy with three published items, at 0.9, 0.7 and 0.4 of the query. */
function setup() {
  const copy = makeVectorCopy();
  copy.vector(QUERY, queryVector(0));
  const chunks = {
    hours: copy.publish({ ...HOURS, vector: scored(0.9) }),
    parking: copy.publish({ ...PARKING, vector: scored(0.7) }),
    holidays: copy.publish({ ...HOLIDAYS, vector: scored(0.4) }),
  };
  return { copy, chunks };
}

function prepare(
  copy: ReturnType<typeof makeVectorCopy>,
  changes: AiEvaluateChange[] = [],
  over: { organizationId?: string; defaultTopK?: number } = {},
) {
  return OverlaySearch.prepare(
    { embedder: copy.embedder, store: copy.vectorStore, chunker: copy.chunker },
    { organizationId: ORG, changes, defaultTopK: 5, ...over },
  );
}

async function failure(run: Promise<unknown>): Promise<KnowledgeTaskError> {
  const error = await run.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(KnowledgeTaskError);
  return error as KnowledgeTaskError;
}

const QUERY_OPTS = { query: QUERY, organizationId: ORG, source: "faq", topK: 5, minScore: 0.5 };

describe("the measure of the round", () => {
  it("is the cosine similarity the vector store scores with", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBe(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBe(-1);
    // The length of a vector changes nothing: only its direction counts.
    expect(cosineSimilarity([3, 0], [0.6, 0.8])).toBeCloseTo(0.6, 12);
    expect(cosineSimilarity(queryVector(0), scored(0.9))).toBeCloseTo(0.9, 12);
  });

  it("is 0 for a vector with no direction", () => {
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], [0, 0])).toBe(0);
  });
});

describe("the search of a full round: the published copy as it is", () => {
  it("embeds the query once and searches the source faq of the organization", async () => {
    const { copy } = setup();
    const search = await prepare(copy);
    const probe = search.probe();

    await probe.retrieve(QUERY_OPTS);

    // No change: nothing was embedded before the query.
    expect(copy.embed).toHaveBeenCalledTimes(1);
    expect(copy.embed).toHaveBeenCalledWith([QUERY]);
    expect(copy.similaritySearch).toHaveBeenCalledTimes(1);
    expect(copy.similaritySearch).toHaveBeenCalledWith({
      queryEmbedding: queryVector(0),
      organizationId: ORG,
      source: "faq",
      topK: 5,
    });
  });

  it("applies the minimum score here, and keeps the best score the search saw", async () => {
    const { copy, chunks } = setup();
    const probe = (await prepare(copy)).probe();

    const hits = await probe.retrieve(QUERY_OPTS);

    // The store was asked for no minimum: the one below 0.5 came back, and is not a hit.
    expect(copy.similaritySearch.mock.calls[0]?.[0]).not.toHaveProperty("minScore");
    expect(hits.map((hit) => hit.chunkId)).toEqual([chunks.hours, chunks.parking]);
    expect(probe.found?.overlay.hits).toBe(hits);
    expect(probe.found?.overlay.identities).toEqual([
      `chunk:${chunks.hours}`,
      `chunk:${chunks.parking}`,
    ]);
    expect(probe.found?.overlay.bestScore).toBeCloseTo(0.9, 12);
    expect(probe.found?.changed).toBe(false);
    expect(probe.failure).toBeUndefined();
  });

  it("the best score is known when nothing reaches the minimum", async () => {
    const { copy } = setup();
    const probe = (await prepare(copy)).probe();

    const hits = await probe.retrieve({ ...QUERY_OPTS, minScore: 0.95 });

    expect(hits).toEqual([]);
    expect(probe.found?.overlay.hits).toEqual([]);
    expect(probe.found?.overlay.bestScore).toBeCloseTo(0.9, 12);
  });

  it("the best score is null when the search saw nothing", async () => {
    const copy = makeVectorCopy();
    copy.vector(QUERY, queryVector(0));
    const probe = (await prepare(copy)).probe();

    expect(await probe.retrieve(QUERY_OPTS)).toEqual([]);
    expect(probe.found?.overlay).toEqual({ hits: [], identities: [], bestScore: null });
  });

  it("returns top_k hits at most, and the default of the round when the caller names none", async () => {
    const { copy, chunks } = setup();
    const search = await prepare(copy, [], { defaultTopK: 1 });

    const two = search.probe();
    expect(
      (await two.retrieve({ ...QUERY_OPTS, topK: 2, minScore: 0 })).map((h) => h.chunkId),
    ).toEqual([chunks.hours, chunks.parking]);
    const byDefault = search.probe();
    const { topK: _unused, ...noTopK } = QUERY_OPTS;
    expect((await byDefault.retrieve(noTopK)).map((h) => h.chunkId)).toEqual([chunks.hours]);
    expect(copy.similaritySearch.mock.calls[1]?.[0].topK).toBe(1);
  });

  it("is of one organization and of the source faq, whatever the caller asks for", async () => {
    const { copy } = setup();
    copy.publish({ ...HOURS, item_id: UNKNOWN_ITEM, vector: scored(1), organizationId: OTHER_ORG });
    const probe = (await prepare(copy)).probe();

    const hits = await probe.retrieve({
      ...QUERY_OPTS,
      organizationId: OTHER_ORG,
      source: "manual",
    });

    expect(copy.similaritySearch.mock.calls[0]?.[0]).toMatchObject({
      organizationId: ORG,
      source: "faq",
    });
    expect(hits.map((hit) => hit.metadata["item_id"])).toEqual([ITEM_A, ITEM_B]);
  });

  it("a blank query searches nothing", async () => {
    const { copy } = setup();
    const probe = (await prepare(copy)).probe();

    expect(await probe.retrieve({ ...QUERY_OPTS, query: "   " })).toEqual([]);
    expect(probe.found).toEqual({
      overlay: { hits: [], identities: [], bestScore: null },
      changed: false,
    });
    expect(copy.embed).not.toHaveBeenCalled();
    expect(copy.similaritySearch).not.toHaveBeenCalled();
  });

  it("each probe keeps what its own search found", async () => {
    const { copy, chunks } = setup();
    copy.vector("where do i park?", queryVector(1));
    const search = await prepare(copy);
    const first = search.probe();
    const second = search.probe();

    await Promise.all([
      first.retrieve(QUERY_OPTS),
      second.retrieve({ ...QUERY_OPTS, query: "where do i park?" }),
    ]);

    expect(first.found?.overlay.identities).toEqual([
      `chunk:${chunks.hours}`,
      `chunk:${chunks.parking}`,
    ]);
    // Nothing is near the second query.
    expect(second.found?.overlay.hits).toEqual([]);
    expect(second.found?.overlay.bestScore).toBeCloseTo(0, 12);
  });
});

describe("the search of a review round: the changes over the published copy", () => {
  it("the vectors of the changes are computed once, when the search is prepared", async () => {
    const { copy } = setup();
    const first = change();
    const second = change({
      item_id: ITEM_B,
      question: "Where can I park?",
      answer: "On the street.",
    });

    const search = await prepare(copy, [first, second]);

    // One call for the round, with the text the index worker would index.
    expect(copy.embed).toHaveBeenCalledTimes(1);
    expect(copy.embed).toHaveBeenCalledWith([itemContent(first), itemContent(second)]);

    await search.probe().retrieve(QUERY_OPTS);
    await search.probe().retrieve(QUERY_OPTS);

    // Each search embeds its query, and nothing else.
    expect(copy.embed).toHaveBeenCalledTimes(3);
    expect(copy.embed.mock.calls.slice(1)).toEqual([[[QUERY]], [[QUERY]]]);
  });

  it("the published chunk of a changed item leaves the list, and the chunk of the change enters it", async () => {
    const { copy, chunks } = setup();
    const pending = change({
      keywords: ["hours", "schedule"],
      category: "General",
      sensitive: true,
    });
    // The new text is nearer the query than the published one was.
    copy.vector(itemContent(pending), scored(0.95));
    const probe = (await prepare(copy, [pending])).probe();

    const hits = await probe.retrieve(QUERY_OPTS);

    // One query vector, two searches: the copy as it is, then without the changed item.
    expect(copy.embed.mock.calls.filter(([texts]) => texts[0] === QUERY)).toHaveLength(1);
    expect(copy.similaritySearch).toHaveBeenCalledTimes(2);
    expect(copy.similaritySearch.mock.calls[0]?.[0]).not.toHaveProperty("exclude");
    expect(copy.similaritySearch.mock.calls[1]?.[0]).toEqual({
      queryEmbedding: queryVector(0),
      organizationId: ORG,
      source: "faq",
      topK: 5,
      exclude: { source: "faq", externalIds: [ITEM_A] },
    });

    expect(probe.found?.overlay.identities).toEqual([
      `change:${ITEM_A}:0`,
      `chunk:${chunks.parking}`,
    ]);
    expect(probe.found?.changed).toBe(true);
    expect(probe.found?.overlay.bestScore).toBeCloseTo(0.95, 12);
    // The chunk of the change: its text, the question as the title, and the
    // metadata the index worker writes.
    expect(hits[0]).toEqual({
      chunkId: -1,
      documentId: -1,
      content: itemContent(pending),
      score: expect.closeTo(0.95, 12) as number,
      source: "faq",
      title: pending.question,
      metadata: { item_id: ITEM_A, version_id: VERSION, sensitive: true, category: "General" },
    });
    expect(hits[1]?.chunkId).toBe(chunks.parking);
  });

  it("the changed text can fall under the minimum score: the item leaves the list and nothing takes its place", async () => {
    const { copy, chunks } = setup();
    const pending = change({ answer: "Ask at the front desk." });
    copy.vector(itemContent(pending), scored(0.3));
    const probe = (await prepare(copy, [pending])).probe();

    await probe.retrieve(QUERY_OPTS);

    expect(probe.found?.overlay.identities).toEqual([`chunk:${chunks.parking}`]);
    expect(probe.found?.overlay.bestScore).toBeCloseTo(0.7, 12);
    expect(probe.found?.changed).toBe(true);
  });

  it("a new item enters the list where its score puts it", async () => {
    const { copy, chunks } = setup();
    const added = change({
      item_id: UNKNOWN_ITEM,
      question: "Do you open on Sundays?",
      answer: "No, we are closed on Sundays.",
    });
    copy.vector(itemContent(added), scored(0.8));
    const probe = (await prepare(copy, [added])).probe();

    await probe.retrieve(QUERY_OPTS);

    expect(probe.found?.overlay.identities).toEqual([
      `chunk:${chunks.hours}`,
      `change:${UNKNOWN_ITEM}:0`,
      `chunk:${chunks.parking}`,
    ]);
    expect(probe.found?.changed).toBe(true);
  });

  it("the merged list is cut at top_k: a change can push a published chunk out", async () => {
    const { copy, chunks } = setup();
    const added = change({ item_id: UNKNOWN_ITEM, question: "Sundays?", answer: "Closed." });
    copy.vector(itemContent(added), scored(0.8));
    const probe = (await prepare(copy, [added])).probe();

    await probe.retrieve({ ...QUERY_OPTS, topK: 2 });

    expect(probe.found?.overlay.identities).toEqual([
      `chunk:${chunks.hours}`,
      `change:${UNKNOWN_ITEM}:0`,
    ]);
  });

  it("a change that alters nothing for the query: the two lists are the same", async () => {
    const { copy, chunks } = setup();
    // The item about holidays was under the minimum score, and so is its new text.
    const pending = change({ ...HOLIDAYS, answer: "On holidays we are closed." });
    copy.vector(itemContent(pending), scored(0.2));
    const probe = (await prepare(copy, [pending])).probe();

    await probe.retrieve(QUERY_OPTS);

    expect(probe.found?.overlay.identities).toEqual([
      `chunk:${chunks.hours}`,
      `chunk:${chunks.parking}`,
    ]);
    expect(probe.found?.changed).toBe(false);
    expect(probe.found?.overlay.bestScore).toBeCloseTo(0.9, 12);
  });

  it("the same text again is still a change: the hit is the chunk of the change, not the stored one", async () => {
    const { copy, chunks } = setup();
    // Only the mark changed: the text, and so the score, are the ones published.
    const pending = change({ ...HOURS, sensitive: true });
    copy.vector(itemContent(pending), scored(0.9));
    const probe = (await prepare(copy, [pending])).probe();

    const hits = await probe.retrieve(QUERY_OPTS);

    expect(probe.found?.overlay.identities).toEqual([
      `change:${ITEM_A}:0`,
      `chunk:${chunks.parking}`,
    ]);
    expect(probe.found?.changed).toBe(true);
    expect(hits[0]?.metadata["sensitive"]).toBe(true);
  });

  it("a chunk of a change that points away from the query is not a hit, as in the store", async () => {
    const { copy, chunks } = setup();
    const pending = change({ item_id: UNKNOWN_ITEM, question: "Opposite?", answer: "Yes." });
    copy.vector(itemContent(pending), scored(-0.5));
    const probe = (await prepare(copy, [pending])).probe();

    const hits = await probe.retrieve({ ...QUERY_OPTS, minScore: 0 });

    expect(hits.map((hit) => hit.chunkId)).toEqual([chunks.hours, chunks.parking, chunks.holidays]);
    expect(probe.found?.changed).toBe(false);
  });

  it("a long change is cut as an item is: one hit per chunk, told apart by its position", async () => {
    const { copy } = setup();
    const long = change({
      answer: Array.from({ length: 700 }, (_unused, index) => `word${index % 9}`).join(" "),
    });
    const pieces = copy.chunker.chunk(itemContent(long));
    expect(pieces.length).toBeGreaterThan(1);
    // Both nearer the query than anything published besides the item itself.
    copy.vector(pieces[0]!.content, scored(0.75));
    copy.vector(pieces[1]!.content, scored(0.8));
    const probe = (await prepare(copy, [long])).probe();

    const hits = await probe.retrieve({ ...QUERY_OPTS, topK: 2 });

    expect(copy.embed.mock.calls[0]?.[0]).toEqual(pieces.map((piece) => piece.content));
    expect(probe.found?.overlay.identities).toEqual([`change:${ITEM_A}:1`, `change:${ITEM_A}:0`]);
    expect(hits.map((hit) => [hit.chunkId, hit.documentId])).toEqual([
      [-2, -1],
      [-1, -1],
    ]);
    expect(hits.every((hit) => hit.title === long.question)).toBe(true);
  });

  it("says which items have a change, however the id is written", async () => {
    const { copy } = setup();
    const pending = change({ item_id: ITEM_A.toUpperCase() });
    copy.vector(itemContent(pending), scored(0.95));
    const search = await prepare(copy, [pending]);

    expect(search.hasChangeOf(ITEM_A)).toBe(true);
    expect(search.hasChangeOf(ITEM_A.toUpperCase())).toBe(true);
    expect(search.hasChangeOf(ITEM_B)).toBe(false);

    const probe = search.probe();
    await probe.retrieve(QUERY_OPTS);
    // The published chunk of the item is left out under any spelling of its
    // id, and the chunk of the change is told by the id in lower case.
    expect(copy.similaritySearch.mock.calls[1]?.[0].exclude).toEqual({
      source: "faq",
      externalIds: [ITEM_A],
    });
    expect(probe.found?.overlay.identities).toEqual([`change:${ITEM_A}:0`, "chunk:2"]);
  });

  it("a search of a full round is never a change", async () => {
    const { copy } = setup();
    const search = await prepare(copy);

    expect(search.hasChangeOf(ITEM_A)).toBe(false);
    const probe = search.probe();
    await probe.retrieve(QUERY_OPTS);
    expect(probe.found?.changed).toBe(false);
  });
});

describe("the search of a round cannot be made", () => {
  const provider = () => new Error("provider echoed: MARKER-PROVIDER-TEXT");

  it("the changes cannot be embedded: embedding_failed, before any search", async () => {
    const { copy } = setup();
    copy.embed.mockRejectedValueOnce(provider());

    const error = await failure(prepare(copy, [change()]));

    expect(error.code).toBe("embedding_failed");
    expect(error.message).not.toContain("MARKER-");
    expect(copy.similaritySearch).not.toHaveBeenCalled();
  });

  it("the embedder returns fewer vectors than texts: embedding_failed", async () => {
    const { copy } = setup();
    copy.embed.mockResolvedValueOnce([]);

    expect((await failure(prepare(copy, [change()]))).code).toBe("embedding_failed");
  });

  it("the query cannot be embedded: the probe keeps embedding_failed", async () => {
    const { copy } = setup();
    const probe = (await prepare(copy)).probe();
    copy.embed.mockRejectedValueOnce(provider());

    const error = await failure(probe.retrieve(QUERY_OPTS));

    expect(error.code).toBe("embedding_failed");
    expect(probe.failure).toBe(error);
    expect(probe.found).toBeUndefined();
    // The text of the provider is kept apart, and what is thrown says none of it.
    expect(error.message).not.toContain("MARKER-");
    expect(copy.similaritySearch).not.toHaveBeenCalled();
  });

  it("the embedder returns no vector for the query: embedding_failed", async () => {
    const { copy } = setup();
    const probe = (await prepare(copy)).probe();
    copy.embed.mockResolvedValueOnce([]);

    expect((await failure(probe.retrieve(QUERY_OPTS))).code).toBe("embedding_failed");
  });

  it.each([
    ["the search of the copy as it is", 0],
    ["the search without the changed items", 1],
  ])("%s fails: the probe keeps store_failed", async (_label, failing) => {
    const { copy } = setup();
    const probe = (await prepare(copy, [change()])).probe();
    const search = copy.similaritySearch.getMockImplementation()!;
    let call = 0;
    copy.similaritySearch.mockImplementation(async (opts) => {
      if (call++ === failing) throw new Error("database echoed: MARKER-DATABASE-TEXT");
      return search(opts);
    });

    const error = await failure(probe.retrieve(QUERY_OPTS));

    expect(error.code).toBe("store_failed");
    expect(probe.failure).toBe(error);
    expect(probe.found).toBeUndefined();
    expect(error.message).not.toContain("MARKER-");
  });
});
