import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_ERROR_MESSAGES,
  aiAuditPayloadSchema,
  type AiAuditInReviewItem,
  type AiAuditItemRef,
  type AiAuditPayload,
} from "../../../../src/knowledge/messages.js";
import type { AuditNeighbourhood } from "../../../../src/knowledge/tasks/audit-groups.js";
import {
  AUDIT_COMPARISONS_PER_TURN,
  AUDIT_EMBED_BATCH,
  AUDIT_READ_BATCH,
  AUDIT_SEARCHES_IN_FLIGHT,
  AUDIT_SEARCH_TOP_K,
  findAuditNeighbours,
  readAuditItems,
} from "../../../../src/knowledge/tasks/audit-neighbours.js";
import { KnowledgeTaskError } from "../../../../src/knowledge/tasks/errors.js";

import {
  inReview,
  itemId,
  makeAuditCopy,
  numberOf,
  plane,
  published,
  versionId,
  type AuditCopy,
  type AuditPublished,
} from "./audit-helpers.js";
import { ORG, OTHER_ORG } from "./helpers.js";

// Invented content: no organization, customer or person is real.

/** A published item as a request names it: its id and the version the copy holds. */
function named(item: AuditPublished): AiAuditItemRef {
  return { item_id: item.item_id, version_id: item.version_id ?? versionId(0) };
}

/** A request the contract accepts: a fixture that it refuses fails the test that wrote it. */
function request(
  publishedItems: AiAuditItemRef[],
  inReviewItems: AiAuditInReviewItem[] = [],
): AiAuditPayload {
  return aiAuditPayloadSchema.parse({
    locale: "pt-BR",
    published: publishedItems,
    in_review: inReviewItems,
  });
}

/** Reads the request and finds the neighbours of what was read, as the report does. */
async function neighboursOf(copy: AuditCopy, payload: AiAuditPayload, minSimilarity = 0.5) {
  const { items, skipped } = await readAuditItems({ store: copy.store }, ORG, payload);
  const found = await findAuditNeighbours(
    { embedder: copy.embedder, vectorStore: copy.vectorStore, chunker: copy.chunker },
    { organizationId: ORG, items, minSimilarity },
  );
  return { items, skipped, found };
}

/** The neighbours by item number: each a pair of the number of the neighbour and its score. */
function view(found: AuditNeighbourhood[]): Record<number, Array<[number, number]>> {
  return Object.fromEntries(
    found.map((item) => [
      numberOf(item.itemId),
      item.neighbours.map((neighbour): [number, number] => [
        numberOf(neighbour.itemId),
        Math.round(neighbour.score * 1000) / 1000,
      ]),
    ]),
  );
}

async function failure(run: Promise<unknown>): Promise<KnowledgeTaskError> {
  const error = await run.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(KnowledgeTaskError);
  return error as KnowledgeTaskError;
}

describe("what an audit report reads", () => {
  it("reads the published items the request names from the copy, and the items in review from the request", async () => {
    const copy = makeAuditCopy();
    const hours = published(1, {
      question: "What are the opening hours of the workshop?",
      answer: "Monday to Friday, from nine to six.",
      keywords: ["hours"],
      sensitive: true,
    });
    copy.publish(hours, plane(0));
    const saturdays = inReview(2, {
      question: "Does the workshop open on Saturdays?",
      answer: "Yes, in the morning.",
      keywords: ["saturday", "weekend"],
    });

    const { items, skipped } = await readAuditItems(
      { store: copy.store },
      ORG,
      request([named(hours)], [saturdays]),
    );

    expect(skipped).toBe(0);
    expect(items).toEqual([
      {
        itemId: hours.item_id,
        versionId: hours.version_id,
        inReview: false,
        sensitive: true,
        question: "What are the opening hours of the workshop?",
        content:
          "What are the opening hours of the workshop?\nhours\nMonday to Friday, from nine to six.",
      },
      {
        itemId: saturdays.item_id,
        versionId: saturdays.version_id,
        inReview: true,
        sensitive: false,
        question: "Does the workshop open on Saturdays?",
        // What the index would hold for it: the question, the keywords and the answer.
        content: "Does the workshop open on Saturdays?\nsaturday, weekend\nYes, in the morning.",
      },
    ]);
    // Only the published items of the request are asked for, by its organization.
    expect(copy.readItems).toHaveBeenCalledTimes(1);
    expect(copy.readItems).toHaveBeenCalledWith(ORG, [hours.item_id]);
  });

  it("the text of an item in review with no answer is the same without the answer", async () => {
    const copy = makeAuditCopy();
    const asked = inReview(1, {
      question: "Do you repair electric bikes?",
      answer: null,
      keywords: ["electric"],
    });
    const bare = inReview(2, { question: "Do you sell helmets?", answer: null });

    const { items } = await readAuditItems({ store: copy.store }, ORG, request([], [asked, bare]));

    expect(items.map((item) => item.content)).toEqual([
      "Do you repair electric bikes?\nelectric",
      "Do you sell helmets?",
    ]);
    // Nothing is published in this request: the copy is not read.
    expect(copy.readItems).not.toHaveBeenCalled();
  });

  it("a published item the copy does not hold at the version requested is left out and counted", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0));
    copy.publish(published(2), plane(0, 10));
    copy.publish(published(4, { version_id: null }), plane(0, 20));
    copy.publish(published(5, { organizationId: OTHER_ORG }), plane(0, 30));
    copy.publish(published(6, { source: "manual" }), plane(0, 40));

    const { items, skipped } = await readAuditItems(
      { store: copy.store },
      ORG,
      request([
        named(published(1)),
        // The copy holds another version of it.
        { item_id: itemId(2), version_id: versionId(99) },
        // The copy does not hold it at all.
        named(published(3)),
        // Its chunks carry no version.
        named(published(4)),
        // Another organization holds an item of that id.
        named(published(5)),
        // A document of another source has that id.
        named(published(6)),
      ]),
    );

    expect(items.map((item) => numberOf(item.itemId))).toEqual([1]);
    expect(skipped).toBe(5);
  });

  it("two spellings of one version are the same version, and the item keeps the ids of the request", async () => {
    const copy = makeAuditCopy();
    const lettered = "abcdef01-1111-4111-8111-111111111111";
    copy.publish(published(1, { version_id: lettered }), plane(0));
    copy.publish(published(2), plane(1));

    const { items, skipped } = await readAuditItems(
      { store: copy.store },
      ORG,
      request([{ item_id: itemId(1), version_id: lettered.toUpperCase() }, named(published(2))]),
    );

    expect(skipped).toBe(0);
    expect(items[0]).toMatchObject({ itemId: itemId(1), versionId: lettered.toUpperCase() });
  });

  it("reads the copy a batch of items at a time", async () => {
    const copy = makeAuditCopy();
    const count = AUDIT_READ_BATCH * 2 + 50;
    const refs = Array.from({ length: count }, (_, n) => named(published(n + 1)));

    const { items, skipped } = await readAuditItems({ store: copy.store }, ORG, request(refs));

    expect(copy.readItems.mock.calls.map(([, ids]) => ids.length)).toEqual([
      AUDIT_READ_BATCH,
      AUDIT_READ_BATCH,
      50,
    ]);
    expect(copy.readItems.mock.calls.flatMap(([, ids]) => ids)).toEqual(
      refs.map((ref) => ref.item_id),
    );
    // The copy holds none of them.
    expect(items).toEqual([]);
    expect(skipped).toBe(count);
  });

  it("a copy that cannot be read is a store_failed, with no text of the database", async () => {
    const copy = makeAuditCopy();
    const down = new Error("connection lost while reading MARKER-TEXT");
    copy.readItems.mockRejectedValueOnce(down);

    const error = await failure(
      readAuditItems(
        { store: copy.store },
        ORG,
        request([named(published(1)), named(published(2))]),
      ),
    );

    expect(error.code).toBe("store_failed");
    expect(error.message).toBe(KNOWLEDGE_ERROR_MESSAGES.store_failed);
    expect(error.cause).toBe(down);
    expect(error.usage).toBeUndefined();
  });
});

describe("the neighbours of an audited item", () => {
  it("a published item finds the published items like it with the vector search of the copy", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    copy.publish(published(2), plane(0, 20));
    // Nothing in common with the other two.
    copy.publish(published(3), plane(1, 0));

    const { found } = await neighboursOf(
      copy,
      request([named(published(1)), named(published(2)), named(published(3))]),
    );

    expect(view(found)).toEqual({ 1: [[2, 0.94]], 2: [[1, 0.94]], 3: [] });
    // One search for each item: its own vector, the organization of the
    // request, the source of the FAQ, and the item itself left out.
    expect(copy.similaritySearch).toHaveBeenCalledTimes(3);
    expect(copy.similaritySearch).toHaveBeenCalledWith({
      queryEmbedding: plane(0, 0),
      organizationId: ORG,
      source: "faq",
      topK: AUDIT_SEARCH_TOP_K,
      exclude: { source: "faq", externalIds: [itemId(1)] },
    });
    expect(copy.similaritySearch).toHaveBeenCalledWith({
      queryEmbedding: plane(0, 20),
      organizationId: ORG,
      source: "faq",
      topK: AUDIT_SEARCH_TOP_K,
      exclude: { source: "faq", externalIds: [itemId(2)] },
    });
  });

  it("the item itself is never its own neighbour, whatever the search returns", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    copy.publish(published(2), plane(0, 20));
    // A store that leaves nothing out: every search finds the item itself first.
    const search = copy.similaritySearch.getMockImplementation()!;
    copy.similaritySearch.mockImplementation(({ exclude: _ignored, ...rest }) => search(rest));

    const { found } = await neighboursOf(copy, request([named(published(1)), named(published(2))]));

    expect(view(found)).toEqual({ 1: [[2, 0.94]], 2: [[1, 0.94]] });
  });

  it("a document of the copy that the request does not name is never read and never a neighbour", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    copy.publish(published(2), plane(0, 40));
    // Nearer the first item than anything the request names.
    copy.publish(published(7), plane(0, 5));
    copy.publish(published(8, { organizationId: OTHER_ORG }), plane(0, 0));
    copy.publish(published(9, { source: "manual" }), plane(0, 0));

    const { found, items } = await neighboursOf(
      copy,
      request([named(published(1)), named(published(2))]),
    );

    expect(items.map((item) => numberOf(item.itemId))).toEqual([1, 2]);
    expect(view(found)).toEqual({ 1: [[2, 0.766]], 2: [[1, 0.766]] });
    expect(copy.readItems.mock.calls.flatMap(([, ids]) => ids)).toEqual([itemId(1), itemId(2)]);
  });

  it("a published item that was skipped is nobody's neighbour", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    // The nearest to the first item, held at another version than the request names.
    copy.publish(published(2), plane(0, 10));
    copy.publish(published(4), plane(0, 40));

    const { found, skipped } = await neighboursOf(
      copy,
      request([
        named(published(1)),
        { item_id: itemId(2), version_id: versionId(99) },
        // The copy does not hold it.
        named(published(3)),
        named(published(4)),
      ]),
    );

    expect(skipped).toBe(2);
    expect(view(found)).toEqual({ 1: [[4, 0.766]], 4: [[1, 0.766]] });
  });

  it("a chunk of another version than the one that was read is not a neighbour", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    copy.publish(published(2), plane(0, 20));
    // The second item is published again between the read and the search.
    const search = copy.similaritySearch.getMockImplementation()!;
    copy.similaritySearch.mockImplementation(async (opts) =>
      (await search(opts)).map((hit) =>
        hit.metadata["item_id"] === itemId(2)
          ? { ...hit, metadata: { ...hit.metadata, version_id: versionId(99) } }
          : hit,
      ),
    );

    const { found } = await neighboursOf(copy, request([named(published(1)), named(published(2))]));

    expect(view(found)).toEqual({ 1: [], 2: [[1, 0.94]] });
  });

  it("an item in review finds a published neighbour and another item in review, and a published item finds them", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    const second = inReview(2);
    const third = inReview(3);
    copy.review(second, plane(0, 20));
    copy.review(third, plane(0, 50));

    const { found } = await neighboursOf(copy, request([named(published(1))], [second, third]));

    expect(view(found)).toEqual({
      1: [
        [2, 0.94],
        [3, 0.643],
      ],
      2: [
        [1, 0.94],
        [3, 0.866],
      ],
      3: [
        [2, 0.866],
        [1, 0.643],
      ],
    });
    // The copy is searched for the published neighbours of the two items in
    // review. The one published item has no other published item to find.
    expect(copy.similaritySearch.mock.calls.map(([opts]) => opts.exclude?.externalIds)).toEqual([
      [itemId(2)],
      [itemId(3)],
    ]);
  });

  it("with no published item audited the copy is not searched: the items in review are compared in memory", async () => {
    const copy = makeAuditCopy();
    const first = inReview(1);
    const second = inReview(2);
    copy.review(first, plane(0, 0));
    copy.review(second, plane(0, 30));

    const { found } = await neighboursOf(copy, request([], [first, second]));

    expect(view(found)).toEqual({ 1: [[2, 0.866]], 2: [[1, 0.866]] });
    expect(copy.similaritySearch).not.toHaveBeenCalled();
  });

  it.each([
    ["at the floor: a neighbour", 0.6, [[2, 0.6]], [[1, 0.6]]],
    ["under the floor: not one", 0.61, [], []],
  ])("a pair %s", async (_label, floor, ofFirst, ofSecond) => {
    // Two vectors that score 0.6 exactly: 3 / 5.
    const published1 = makeAuditCopy();
    published1.publish(published(1), [1, 0]);
    published1.publish(published(2), [3, 4]);
    const inMemory = makeAuditCopy();
    const first = inReview(1);
    const second = inReview(2);
    inMemory.review(first, [1, 0]);
    inMemory.review(second, [3, 4]);

    const bySearch = await neighboursOf(
      published1,
      request([named(published(1)), named(published(2))]),
      floor,
    );
    const byComparison = await neighboursOf(inMemory, request([], [first, second]), floor);

    for (const { found } of [bySearch, byComparison]) {
      expect(view(found)).toEqual({ 1: ofFirst, 2: ofSecond });
    }
  });

  it("each item keeps its 5 best neighbours, published and in review together, best first", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    copy.publish(published(2), plane(0, 10));
    copy.publish(published(3), plane(0, 30));
    copy.publish(published(4), plane(0, 50));
    const pending = [inReview(5), inReview(6), inReview(7), inReview(8)];
    copy.review(pending[0]!, plane(0, 20));
    copy.review(pending[1]!, plane(0, 40));
    copy.review(pending[2]!, plane(0, 55));
    copy.review(pending[3]!, plane(0, 58));

    const { found } = await neighboursOf(
      copy,
      request(
        [1, 2, 3, 4].map((n) => named(published(n))),
        pending,
      ),
    );

    // Seven items are at or above the floor of the first one: the two last are left out.
    expect(view(found)[1]).toEqual([
      [2, 0.985],
      [5, 0.94],
      [3, 0.866],
      [6, 0.766],
      [4, 0.643],
    ]);
  });

  it("two neighbours that score the same are taken by item id", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    copy.publish(published(3), plane(0, 20));
    copy.publish(published(2), plane(0, -20));

    const { found } = await neighboursOf(
      copy,
      request([named(published(1)), named(published(3)), named(published(2))]),
    );

    expect(view(found)[1]).toEqual([
      [2, 0.94],
      [3, 0.94],
    ]);
  });

  it("the score of a neighbour is the best among its chunks, and an item of several chunks is searched with each of its vectors", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0, 0));
    // Two paragraphs, so two chunks: the second is the one like the first item.
    const long = published(2, { answer: "The first part of the answer.\n\nThe second part." });
    copy.publish(long, plane(0, 50), plane(0, 20));
    const pending = inReview(3, { answer: "A part about something else.\n\nAnother part." });
    copy.review(pending, plane(1, 0), plane(0, 5));

    const { found } = await neighboursOf(
      copy,
      request([named(published(1)), named(long)], [pending]),
    );

    expect(view(found)).toEqual({
      1: [
        [3, 0.996],
        [2, 0.94],
      ],
      2: [
        [3, 0.966],
        [1, 0.94],
      ],
      3: [
        [1, 0.996],
        [2, 0.966],
      ],
    });
    // One search for each vector: 1 of the first item, 2 of each of the others.
    expect(copy.similaritySearch).toHaveBeenCalledTimes(5);
    const ofTheLongOne = copy.similaritySearch.mock.calls
      .map(([opts]) => opts)
      .filter((opts) => opts.exclude?.externalIds[0] === itemId(2));
    expect(ofTheLongOne.map((opts) => opts.queryEmbedding)).toEqual([plane(0, 50), plane(0, 20)]);
  });

  it("embeds the texts in batches, not one call per item", async () => {
    const copy = makeAuditCopy();
    const refs: AiAuditItemRef[] = [];
    for (let n = 1; n <= AUDIT_EMBED_BATCH + 20; n++) {
      copy.publish(published(n), plane(n % 8, n));
      refs.push(named(published(n)));
    }
    const pending: AiAuditInReviewItem[] = [];
    for (let n = 1; n <= AUDIT_EMBED_BATCH + 10; n++) {
      pending.push(inReview(1000 + n, { question: `Pending question ${n} of the workshop?` }));
      copy.review(pending.at(-1)!, plane(n % 8, n + 0.5));
    }

    const { items } = await neighboursOf(copy, request(refs, pending));

    // 230 texts of one chunk each: two full batches and the rest.
    expect(items).toHaveLength(AUDIT_EMBED_BATCH * 2 + 30);
    expect(copy.embed.mock.calls.map(([texts]) => texts.length)).toEqual([
      AUDIT_EMBED_BATCH,
      AUDIT_EMBED_BATCH,
      30,
    ]);
    // In the order of the items: the published ones, then the ones in review.
    expect(copy.embed.mock.calls.flatMap(([texts]) => texts)).toEqual(
      items.map((item) => item.content),
    );
  });

  it("never has more than a few searches of the copy in flight", async () => {
    const copy = makeAuditCopy();
    const refs: AiAuditItemRef[] = [];
    for (let n = 1; n <= 12; n++) {
      copy.publish(published(n), plane(0, n));
      refs.push(named(published(n)));
    }

    await neighboursOf(copy, request(refs));

    expect(copy.similaritySearch).toHaveBeenCalledTimes(12);
    expect(AUDIT_SEARCHES_IN_FLIGHT).toBe(4);
    expect(copy.peak()).toBe(AUDIT_SEARCHES_IN_FLIGHT);
  });

  it("gives the event loop a turn between batches of comparisons in memory", async () => {
    const copy = makeAuditCopy();
    const pending: AiAuditInReviewItem[] = [];
    for (let n = 1; n <= 60; n++) {
      pending.push(inReview(n));
      copy.review(pending.at(-1)!, plane(n % 8, n));
    }
    const { items } = await readAuditItems({ store: copy.store }, ORG, request([], pending));
    // What only runs when the event loop turns.
    let turns = 0;
    let watching = true;
    const tick = (): void => {
      if (!watching) return;
      turns += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    await findAuditNeighbours(
      { embedder: copy.embedder, vectorStore: copy.vectorStore, chunker: copy.chunker },
      { organizationId: ORG, items, minSimilarity: 0.5 },
    );
    watching = false;

    // 60 items against the 59 others: more than three batches of comparisons.
    expect(60 * 59).toBeGreaterThan(AUDIT_COMPARISONS_PER_TURN * 3);
    expect(turns).toBeGreaterThanOrEqual(2);
  });

  it("with fewer than two items there is nothing to compare: nothing is embedded or searched", async () => {
    const copy = makeAuditCopy();
    copy.publish(published(1), plane(0));
    const { items } = await readAuditItems(
      { store: copy.store },
      ORG,
      request([named(published(1)), named(published(2))]),
    );

    const found = await findAuditNeighbours(
      { embedder: copy.embedder, vectorStore: copy.vectorStore, chunker: copy.chunker },
      { organizationId: ORG, items, minSimilarity: 0.5 },
    );

    expect(view(found)).toEqual({ 1: [] });
    expect(copy.embed).not.toHaveBeenCalled();
    expect(copy.similaritySearch).not.toHaveBeenCalled();
  });

  describe("when a vector cannot be made or searched", () => {
    function twelve() {
      const copy = makeAuditCopy();
      const refs: AiAuditItemRef[] = [];
      for (let n = 1; n <= 12; n++) {
        copy.publish(published(n), plane(0, n));
        refs.push(named(published(n)));
      }
      return { copy, payload: request(refs) };
    }

    it("the embedder fails: embedding_failed, and the copy is not searched", async () => {
      const { copy, payload } = twelve();
      const down = new Error("provider echoed: MARKER-TEXT");
      copy.embed.mockRejectedValueOnce(down);

      const error = await failure(neighboursOf(copy, payload));

      expect(error.code).toBe("embedding_failed");
      expect(error.message).toBe(KNOWLEDGE_ERROR_MESSAGES.embedding_failed);
      expect(error.cause).toBe(down);
      expect(copy.similaritySearch).not.toHaveBeenCalled();
    });

    it("the embedder returns fewer vectors than texts: embedding_failed", async () => {
      const { copy, payload } = twelve();
      copy.embed.mockResolvedValueOnce([plane(0)]);

      const error = await failure(neighboursOf(copy, payload));

      expect(error.code).toBe("embedding_failed");
      expect(copy.similaritySearch).not.toHaveBeenCalled();
    });

    it("a search of the copy fails: embedding_failed, and no further search is started", async () => {
      const { copy, payload } = twelve();
      const down = new Error("the database said: MARKER-TEXT");
      copy.similaritySearch.mockRejectedValueOnce(down);

      const error = await failure(neighboursOf(copy, payload));

      expect(error.code).toBe("embedding_failed");
      expect(error.message).toBe(KNOWLEDGE_ERROR_MESSAGES.embedding_failed);
      expect(error.cause).toBe(down);
      // The searches that were in flight with it, and none after.
      expect(copy.similaritySearch.mock.calls.length).toBeLessThanOrEqual(AUDIT_SEARCHES_IN_FLIGHT);
    });
  });
});
