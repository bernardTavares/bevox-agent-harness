import { describe, expect, it, vi, type Mock } from "vitest";

import type {
  FaqChunkInput,
  FaqDocumentInput,
  FaqDocumentState,
  FaqIndexStore,
  FaqItemTransaction,
} from "../../../src/knowledge/faq-index-store.js";
import {
  FaqKnowledgeIndexer,
  KnowledgeIndexError,
  itemContent,
} from "../../../src/knowledge/indexer.js";
import {
  KNOWLEDGE_ERROR_MESSAGES,
  type IndexUpsertPayload,
} from "../../../src/knowledge/messages.js";
import { RecursiveChunker } from "../../../src/rag/chunker.js";
import { sha256 } from "../../../src/rag/embedder.js";
import type { Chunker, Embedder } from "../../../src/rag/types.js";

// Made-up ids: the right shape for a UUID and nothing else.
const ORG = "22222222-2222-4222-8222-222222222222";
const OTHER_ORG = "99999999-9999-4999-8999-999999999999";
const ITEM = "33333333-3333-4333-8333-333333333333";
const OTHER_ITEM = "55555555-5555-4555-8555-555555555555";
const VERSION = "44444444-4444-4444-8444-444444444444";
const NEXT_VERSION = "66666666-6666-4666-8666-666666666666";

const MODEL = "test-embedding-model";

function upsertItem(over: Partial<IndexUpsertPayload> = {}): IndexUpsertPayload {
  return {
    item_id: ITEM,
    version_id: VERSION,
    revision: 3,
    question: "What are the opening hours?",
    answer: "Monday to Friday, from 9 am to 6 pm.",
    keywords: ["hours", "opening"],
    category: "General",
    sensitive: false,
    ...over,
  };
}

interface StoredDocument extends FaqDocumentInput {
  id: number;
  chunks: FaqChunkInput[];
}

type StoreOperation =
  | "read"
  | "begin"
  | "tx.read"
  | "putDocument"
  | "replaceChunks"
  | "setDocumentMetadata"
  | "setChunkMetadata"
  | "commit"
  | "rollback"
  | "reconcile";

/**
 * The search copy in memory. A transaction is a snapshot: when the work
 * throws, the copy goes back to what it was, as a ROLLBACK does.
 */
class MemoryFaqStore implements FaqIndexStore {
  documents = new Map<string, StoredDocument>();
  /** Every operation, in order. */
  operations: StoreOperation[] = [];
  /** Operations that fail the next time they run. */
  failures = new Map<StoreOperation, Error>();
  /** Runs once, right before the next transaction starts: another writer getting in first. */
  beforeTransaction: (() => void) | undefined;
  private nextId = 1;

  private key(organizationId: string, itemId: string): string {
    return `${organizationId}:${itemId}`;
  }

  private step(operation: StoreOperation): void {
    this.operations.push(operation);
    const failure = this.failures.get(operation);
    if (failure) {
      this.failures.delete(operation);
      throw failure;
    }
  }

  private state(organizationId: string, itemId: string): FaqDocumentState | null {
    const doc = this.documents.get(this.key(organizationId, itemId));
    if (!doc) return null;
    const revision = doc.metadata["revision"];
    return {
      id: doc.id,
      contentHash: doc.contentHash,
      metadata: doc.metadata,
      revision: typeof revision === "number" ? revision : null,
      deleted: doc.metadata["deleted"] === true,
      chunks: doc.chunks.length,
    };
  }

  get(itemId: string, organizationId = ORG): StoredDocument | undefined {
    return this.documents.get(this.key(organizationId, itemId));
  }

  /** The operations that change the copy. */
  writes(): StoreOperation[] {
    return this.operations.filter((op) =>
      ["putDocument", "replaceChunks", "setDocumentMetadata", "setChunkMetadata"].includes(op),
    );
  }

  async read(organizationId: string, itemId: string): Promise<FaqDocumentState | null> {
    this.step("read");
    return this.state(organizationId, itemId);
  }

  async withItem<T>(
    organizationId: string,
    itemId: string,
    work: (tx: FaqItemTransaction) => Promise<T>,
  ): Promise<T> {
    this.beforeTransaction?.();
    this.beforeTransaction = undefined;
    const snapshot = structuredClone(this.documents);
    const key = this.key(organizationId, itemId);
    const find = (documentId: number): StoredDocument => {
      const doc = [...this.documents.values()].find((d) => d.id === documentId);
      if (!doc) throw new Error(`no document ${documentId}`);
      return doc;
    };
    const tx: FaqItemTransaction = {
      read: async () => {
        this.step("tx.read");
        return this.state(organizationId, itemId);
      },
      putDocument: async (input) => {
        this.step("putDocument");
        const existing = this.documents.get(key);
        const doc: StoredDocument = {
          ...input,
          id: existing?.id ?? this.nextId++,
          chunks: existing?.chunks ?? [],
        };
        this.documents.set(key, doc);
        return doc.id;
      },
      replaceChunks: async (documentId, chunks) => {
        const doc = find(documentId);
        // The old chunks go first, as in the real store: a failure after
        // this point must not survive the transaction.
        doc.chunks = [];
        this.step("replaceChunks");
        doc.chunks = [...chunks];
      },
      setDocumentMetadata: async (documentId, metadata) => {
        this.step("setDocumentMetadata");
        find(documentId).metadata = metadata;
      },
      setChunkMetadata: async (documentId, metadata) => {
        this.step("setChunkMetadata");
        const doc = find(documentId);
        doc.chunks = doc.chunks.map((chunk) => ({ ...chunk, metadata }));
      },
    };
    this.step("begin");
    try {
      const result = await work(tx);
      this.step("commit");
      return result;
    } catch (err) {
      this.documents = snapshot;
      this.operations.push("rollback");
      throw err;
    }
  }

  async reconcile(organizationId: string, keep: readonly string[]): Promise<number> {
    this.step("reconcile");
    let removed = 0;
    for (const [key, doc] of [...this.documents]) {
      if (!key.startsWith(`${organizationId}:`)) continue;
      const itemId = key.slice(organizationId.length + 1);
      if (keep.includes(itemId)) {
        const { revision: _revision, ...rest } = doc.metadata;
        doc.metadata = rest;
      } else {
        this.documents.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

/** One vector per text, derived from the text: equal texts get equal vectors. */
function makeEmbedder(): Embedder & { embed: Mock<Embedder["embed"]> } {
  return {
    model: MODEL,
    dim: 4,
    embed: vi.fn<Embedder["embed"]>(async (texts) => texts.map((text) => [text.length, 1, 2, 3])),
  };
}

function setup(over: { chunker?: Chunker } = {}) {
  const store = new MemoryFaqStore();
  const embedder = makeEmbedder();
  const chunker = over.chunker ?? new RecursiveChunker();
  const indexer = new FaqKnowledgeIndexer({ store, chunker, embedder });
  return { store, embedder, indexer };
}

/** A chunker that cuts the text in fixed pieces, so one item has several chunks. */
function pieceChunker(size: number): Chunker {
  return {
    chunk(content: string) {
      const out = [];
      for (let i = 0; i < content.length; i += size) {
        const piece = content.slice(i, i + size);
        out.push({ content: piece, tokenCount: piece.length });
      }
      return out;
    },
  };
}

describe("itemContent", () => {
  it("is the question, the keywords on one line and the answer, one part per line", () => {
    expect(
      itemContent({
        question: "What are the opening hours?",
        keywords: ["hours", "opening"],
        answer: "Monday to Friday, from 9 am to 6 pm.",
      }),
    ).toBe("What are the opening hours?\nhours, opening\nMonday to Friday, from 9 am to 6 pm.");
  });

  it("leaves the keywords line out when there are none", () => {
    expect(
      itemContent({
        question: "What are the opening hours?",
        keywords: [],
        answer: "Monday to Friday, from 9 am to 6 pm.",
      }),
    ).toBe("What are the opening hours?\nMonday to Friday, from 9 am to 6 pm.");
  });

  it("an item with no answer yet is the same without the answer", () => {
    expect(
      itemContent({
        question: "Do you open on Saturdays?",
        keywords: ["saturday", "weekend"],
        answer: null,
      }),
    ).toBe("Do you open on Saturdays?\nsaturday, weekend");
    expect(itemContent({ question: "Do you open on Saturdays?", keywords: [], answer: null })).toBe(
      "Do you open on Saturdays?",
    );
  });
});

describe("FaqKnowledgeIndexer.upsert: a new item", () => {
  it("chunks the text, asks for the vectors and writes the document and its chunks", async () => {
    const { store, embedder, indexer } = setup();
    const item = upsertItem();
    const content = itemContent(item);

    const result = await indexer.upsert(ORG, item);

    expect(result).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(embedder.embed).toHaveBeenCalledTimes(1);
    expect(embedder.embed).toHaveBeenCalledWith([content]);

    const doc = store.get(ITEM);
    expect(doc).toMatchObject({
      title: item.question,
      content,
      contentHash: sha256(content),
      metadata: {
        item_id: ITEM,
        version_id: VERSION,
        sensitive: false,
        category: "General",
        revision: 3,
      },
    });
    expect(doc?.chunks).toEqual([
      {
        content,
        tokenCount: expect.any(Number),
        embedding: [content.length, 1, 2, 3],
        embeddingModel: MODEL,
        metadata: { item_id: ITEM, version_id: VERSION, sensitive: false, category: "General" },
      },
    ]);
  });

  it("puts the item's metadata on every chunk", async () => {
    const { store, embedder, indexer } = setup({ chunker: pieceChunker(20) });
    const item = upsertItem({ sensitive: true, category: null });
    const pieces = Math.ceil(itemContent(item).length / 20);

    const result = await indexer.upsert(ORG, item);

    expect(result).toEqual({ chunks: pieces, reembedded: true, applied: true });
    expect(pieces).toBeGreaterThan(1);
    expect(embedder.embed).toHaveBeenCalledTimes(1);
    expect(embedder.embed.mock.calls[0]?.[0]).toHaveLength(pieces);
    const chunks = store.get(ITEM)?.chunks ?? [];
    expect(chunks).toHaveLength(pieces);
    for (const chunk of chunks) {
      expect(chunk.metadata).toEqual({
        item_id: ITEM,
        version_id: VERSION,
        sensitive: true,
        category: null,
      });
      expect(chunk.embeddingModel).toBe(MODEL);
    }
    // The revision is the document's, not the chunk's.
    expect(store.get(ITEM)?.metadata).toEqual({
      item_id: ITEM,
      version_id: VERSION,
      sensitive: true,
      category: null,
      revision: 3,
    });
  });

  it("computes the vectors before the transaction starts, and writes inside one transaction", async () => {
    const { store, embedder, indexer } = setup();
    const order: string[] = [];
    embedder.embed.mockImplementationOnce(async (texts) => {
      order.push(`embed after ${store.operations.join(",")}`);
      return texts.map(() => [0, 0, 0, 1]);
    });

    await indexer.upsert(ORG, upsertItem());

    // No transaction was open while the provider was being called.
    expect(order).toEqual(["embed after read"]);
    expect(store.operations).toEqual([
      "read",
      "begin",
      "tx.read",
      "putDocument",
      "replaceChunks",
      "commit",
    ]);
  });

  it("keeps the items of two organizations apart", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem());
    await indexer.upsert(OTHER_ORG, upsertItem({ answer: "Another answer.", revision: 1 }));

    expect(store.get(ITEM, ORG)?.content).toContain("Monday to Friday");
    expect(store.get(ITEM, OTHER_ORG)?.content).toContain("Another answer.");
  });
});

describe("FaqKnowledgeIndexer.upsert: the same content again", () => {
  it("writes nothing and asks for no vector when nothing changed", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem());
    const before = structuredClone(store.get(ITEM));
    embedder.embed.mockClear();
    store.operations = [];

    const result = await indexer.upsert(ORG, upsertItem());

    expect(result).toEqual({ chunks: 1, reembedded: false, applied: true });
    expect(embedder.embed).not.toHaveBeenCalled();
    expect(store.writes()).toEqual([]);
    expect(store.get(ITEM)).toEqual(before);
  });

  it("updates only the metadata, of the document and of its chunks, when the version changed", async () => {
    const { store, embedder, indexer } = setup({ chunker: pieceChunker(30) });
    const first = await indexer.upsert(ORG, upsertItem());
    const before = structuredClone(store.get(ITEM));
    embedder.embed.mockClear();
    store.operations = [];

    const result = await indexer.upsert(
      ORG,
      upsertItem({ version_id: NEXT_VERSION, revision: 4, sensitive: true, category: "Billing" }),
    );

    expect(result).toEqual({ chunks: first.chunks, reembedded: false, applied: true });
    expect(embedder.embed).not.toHaveBeenCalled();
    expect(store.writes()).toEqual(["setDocumentMetadata", "setChunkMetadata"]);
    const after = store.get(ITEM);
    expect(after?.metadata).toEqual({
      item_id: ITEM,
      version_id: NEXT_VERSION,
      sensitive: true,
      category: "Billing",
      revision: 4,
    });
    expect(after?.chunks).toHaveLength(first.chunks);
    after?.chunks.forEach((chunk, i) => {
      expect(chunk.metadata).toEqual({
        item_id: ITEM,
        version_id: NEXT_VERSION,
        sensitive: true,
        category: "Billing",
      });
      // The text and the vector of the chunk were not touched.
      expect(chunk.content).toBe(before?.chunks[i]?.content);
      expect(chunk.embedding).toEqual(before?.chunks[i]?.embedding);
    });
    expect(after?.content).toBe(before?.content);
    expect(after?.contentHash).toBe(before?.contentHash);
  });

  it.each([
    ["sensitive", { sensitive: true }],
    ["the category", { category: "Billing" }],
    ["the category, to none", { category: null }],
    ["the version", { version_id: NEXT_VERSION }],
  ])("updates the metadata when only %s changed", async (_label, over) => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem());
    embedder.embed.mockClear();
    store.operations = [];

    const result = await indexer.upsert(ORG, upsertItem(over));

    expect(result).toEqual({ chunks: 1, reembedded: false, applied: true });
    expect(embedder.embed).not.toHaveBeenCalled();
    expect(store.writes()).toEqual(["setDocumentMetadata", "setChunkMetadata"]);
    expect(store.get(ITEM)?.metadata).toMatchObject(over);
    expect(store.get(ITEM)?.chunks[0]?.metadata).toMatchObject(over);
  });

  it("stores a higher revision on the document alone: the chunks carry no revision", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem());
    embedder.embed.mockClear();
    store.operations = [];

    const result = await indexer.upsert(ORG, upsertItem({ revision: 9 }));

    expect(result).toEqual({ chunks: 1, reembedded: false, applied: true });
    expect(embedder.embed).not.toHaveBeenCalled();
    expect(store.writes()).toEqual(["setDocumentMetadata"]);
    expect(store.get(ITEM)?.metadata["revision"]).toBe(9);
  });
});

describe("FaqKnowledgeIndexer.upsert: new content", () => {
  it("does the work again and replaces the old chunks", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem());
    embedder.embed.mockClear();

    const next = upsertItem({
      answer: "Every day, from 8 am to 8 pm.",
      version_id: NEXT_VERSION,
      revision: 4,
    });
    const result = await indexer.upsert(ORG, next);

    expect(result).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(embedder.embed).toHaveBeenCalledWith([itemContent(next)]);
    const doc = store.get(ITEM);
    expect(doc?.contentHash).toBe(sha256(itemContent(next)));
    expect(doc?.metadata).toMatchObject({ version_id: NEXT_VERSION, revision: 4 });
    expect(doc?.chunks).toHaveLength(1);
    expect(doc?.chunks[0]?.content).toContain("Every day");
    expect(doc?.chunks[0]?.metadata).toMatchObject({ version_id: NEXT_VERSION });
  });

  it("a change of keywords alone is new content", async () => {
    const { embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem());
    embedder.embed.mockClear();

    const result = await indexer.upsert(ORG, upsertItem({ keywords: ["schedule"], revision: 4 }));

    expect(result).toMatchObject({ reembedded: true, applied: true });
    expect(embedder.embed).toHaveBeenCalledTimes(1);
  });
});

describe("FaqKnowledgeIndexer.upsert: the revision never goes backwards", () => {
  it("refuses a lower revision: nothing is written and no vector is asked for", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 5 }));
    const before = structuredClone(store.get(ITEM));
    embedder.embed.mockClear();
    store.operations = [];

    const result = await indexer.upsert(
      ORG,
      upsertItem({ revision: 4, answer: "An older answer.", version_id: NEXT_VERSION }),
    );

    expect(result).toEqual({ chunks: 1, reembedded: false, applied: false });
    expect(embedder.embed).not.toHaveBeenCalled();
    expect(store.writes()).toEqual([]);
    expect(store.get(ITEM)).toEqual(before);
  });

  it("applies an equal revision: the same state sent again", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 5 }));
    embedder.embed.mockClear();

    const same = await indexer.upsert(ORG, upsertItem({ revision: 5 }));
    expect(same).toEqual({ chunks: 1, reembedded: false, applied: true });
    expect(embedder.embed).not.toHaveBeenCalled();

    // An equal revision with another text still applies: equal is not lower.
    const other = await indexer.upsert(ORG, upsertItem({ revision: 5, answer: "Another answer." }));
    expect(other).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(store.get(ITEM)?.content).toContain("Another answer.");
  });

  it("re-checks the revision inside the transaction: a newer write that got in first wins", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 3 }));
    embedder.embed.mockClear();
    store.operations = [];
    // Between the first read and the transaction, another worker stores revision 9.
    store.beforeTransaction = () => {
      const doc = store.get(ITEM);
      if (doc) doc.metadata = { ...doc.metadata, revision: 9 };
    };

    const result = await indexer.upsert(
      ORG,
      upsertItem({ revision: 4, answer: "A text that lost the race." }),
    );

    expect(result).toEqual({ chunks: 1, reembedded: false, applied: false });
    // The vectors were computed, but nothing was written.
    expect(embedder.embed).toHaveBeenCalledTimes(1);
    expect(store.writes()).toEqual([]);
    expect(store.get(ITEM)?.content).not.toContain("lost the race");
    expect(store.get(ITEM)?.metadata["revision"]).toBe(9);
  });

  it("computes the vectors and tries again when the content changed after the first read", async () => {
    const { store, embedder, indexer } = setup();
    const item = upsertItem({ revision: 3 });
    await indexer.upsert(ORG, item);
    embedder.embed.mockClear();
    store.operations = [];
    // The first read sees the same content, so no vector is computed. Before
    // the transaction, another worker replaces the content at a lower revision.
    store.beforeTransaction = () => {
      const doc = store.get(ITEM);
      if (doc) {
        doc.content = "older text";
        doc.contentHash = sha256("older text");
        doc.metadata = { ...doc.metadata, revision: 2 };
      }
    };

    const result = await indexer.upsert(ORG, item);

    expect(result).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(embedder.embed).toHaveBeenCalledTimes(1);
    // The first transaction wrote nothing; the vectors were computed outside
    // of any transaction; the second one wrote.
    expect(store.operations).toEqual([
      "read",
      "begin",
      "tx.read",
      "commit",
      "begin",
      "tx.read",
      "putDocument",
      "replaceChunks",
      "commit",
    ]);
    expect(store.get(ITEM)?.contentHash).toBe(sha256(itemContent(item)));
    expect(store.get(ITEM)?.metadata["revision"]).toBe(3);
  });

  it("accepts any revision for a document that holds none", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 8 }));
    await indexer.reconcile(ORG, [ITEM]);
    expect(store.get(ITEM)?.metadata).not.toHaveProperty("revision");

    const result = await indexer.upsert(ORG, upsertItem({ revision: 2, answer: "Restored text." }));

    expect(result).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(store.get(ITEM)?.metadata["revision"]).toBe(2);
    expect(store.get(ITEM)?.content).toContain("Restored text.");
  });
});

describe("FaqKnowledgeIndexer.delete", () => {
  it("removes the chunks and the text and leaves a tombstone with the revision", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 3 }));
    store.operations = [];

    const result = await indexer.delete(ORG, { item_id: ITEM, revision: 4 });

    expect(result).toEqual({ deleted: true, applied: true });
    const doc = store.get(ITEM);
    expect(doc).toMatchObject({
      title: null,
      content: "",
      contentHash: "",
      metadata: { item_id: ITEM, revision: 4, deleted: true },
    });
    expect(Object.keys(doc?.metadata ?? {}).sort()).toEqual(["deleted", "item_id", "revision"]);
    expect(doc?.chunks).toEqual([]);
    // One transaction, revision read inside it.
    expect(store.operations).toEqual([
      "begin",
      "tx.read",
      "putDocument",
      "replaceChunks",
      "commit",
    ]);
  });

  it("leaves a tombstone for an item the copy never saw: deleted is false", async () => {
    const { store, indexer } = setup();

    const result = await indexer.delete(ORG, { item_id: ITEM, revision: 2 });

    expect(result).toEqual({ deleted: false, applied: true });
    expect(store.get(ITEM)).toMatchObject({
      content: "",
      metadata: { item_id: ITEM, revision: 2, deleted: true },
      chunks: [],
    });
  });

  it("deleting twice: the second one finds no live content", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 3 }));
    expect(await indexer.delete(ORG, { item_id: ITEM, revision: 4 })).toEqual({
      deleted: true,
      applied: true,
    });
    store.operations = [];

    // The same request again changes nothing.
    expect(await indexer.delete(ORG, { item_id: ITEM, revision: 4 })).toEqual({
      deleted: false,
      applied: true,
    });
    expect(store.writes()).toEqual([]);

    // A later delete moves the revision of the tombstone forward.
    expect(await indexer.delete(ORG, { item_id: ITEM, revision: 6 })).toEqual({
      deleted: false,
      applied: true,
    });
    expect(store.get(ITEM)?.metadata).toEqual({ item_id: ITEM, revision: 6, deleted: true });
  });

  it("refuses a delete older than what the copy holds", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 5 }));
    const before = structuredClone(store.get(ITEM));
    store.operations = [];

    const result = await indexer.delete(ORG, { item_id: ITEM, revision: 4 });

    expect(result).toEqual({ deleted: false, applied: false });
    expect(store.writes()).toEqual([]);
    expect(store.get(ITEM)).toEqual(before);
  });

  it("applies a delete at the revision the copy holds", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 5 }));

    expect(await indexer.delete(ORG, { item_id: ITEM, revision: 5 })).toEqual({
      deleted: true,
      applied: true,
    });
    expect(store.get(ITEM)?.metadata).toEqual({ item_id: ITEM, revision: 5, deleted: true });
  });

  it("an older upsert that arrives after the delete is refused", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 3 }));
    await indexer.delete(ORG, { item_id: ITEM, revision: 5 });
    embedder.embed.mockClear();
    store.operations = [];

    const result = await indexer.upsert(ORG, upsertItem({ revision: 4 }));

    expect(result).toEqual({ chunks: 0, reembedded: false, applied: false });
    expect(embedder.embed).not.toHaveBeenCalled();
    expect(store.writes()).toEqual([]);
    expect(store.get(ITEM)?.metadata).toEqual({ item_id: ITEM, revision: 5, deleted: true });
    expect(store.get(ITEM)?.chunks).toEqual([]);
  });

  it.each([
    ["a newer revision", 6],
    ["the revision of the tombstone", 5],
  ])("an upsert with %s brings the item back", async (_label, revision) => {
    const { store, embedder, indexer } = setup();
    const item = upsertItem({ revision: 3 });
    await indexer.upsert(ORG, item);
    await indexer.delete(ORG, { item_id: ITEM, revision: 5 });
    embedder.embed.mockClear();

    // The same text as before the delete: the tombstone is not "the same content".
    const result = await indexer.upsert(ORG, { ...item, revision });

    expect(result).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(embedder.embed).toHaveBeenCalledTimes(1);
    const doc = store.get(ITEM);
    expect(doc?.content).toBe(itemContent(item));
    expect(doc?.metadata).toEqual({
      item_id: ITEM,
      version_id: VERSION,
      sensitive: false,
      category: "General",
      revision,
    });
    expect(doc?.metadata).not.toHaveProperty("deleted");
    expect(doc?.chunks).toHaveLength(1);
  });
});

describe("FaqKnowledgeIndexer.reconcile", () => {
  it("removes what is not in keep and reports how many documents went away", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem());
    await indexer.upsert(ORG, upsertItem({ item_id: OTHER_ITEM }));
    await indexer.upsert(OTHER_ORG, upsertItem({ item_id: OTHER_ITEM }));

    const result = await indexer.reconcile(ORG, [ITEM]);

    expect(result).toEqual({ deleted: 1 });
    expect(store.get(ITEM)).toBeDefined();
    expect(store.get(OTHER_ITEM)).toBeUndefined();
    // Another organization is never touched.
    expect(store.get(OTHER_ITEM, OTHER_ORG)).toBeDefined();
  });

  it("an empty keep removes every document, tombstones included", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem());
    await indexer.delete(ORG, { item_id: OTHER_ITEM, revision: 1 });

    expect(await indexer.reconcile(ORG, [])).toEqual({ deleted: 2 });
    expect(store.documents.size).toBe(0);
  });

  it("forgets the revision of the items it keeps, so a lower revision applies after it", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 7 }));
    await indexer.delete(ORG, { item_id: OTHER_ITEM, revision: 9 });

    expect(await indexer.reconcile(ORG, [ITEM, OTHER_ITEM])).toEqual({ deleted: 0 });

    // The live item: a lower revision with new text applies.
    expect(
      await indexer.upsert(ORG, upsertItem({ revision: 1, answer: "The text of the backup." })),
    ).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(store.get(ITEM)?.metadata["revision"]).toBe(1);
    // The tombstone: a lower revision brings the item back.
    expect(
      await indexer.upsert(ORG, upsertItem({ item_id: OTHER_ITEM, revision: 2 })),
    ).toMatchObject({ applied: true, reembedded: true });
    expect(store.get(OTHER_ITEM)?.metadata).not.toHaveProperty("deleted");
  });

  it("passes keep to the store as it came", async () => {
    const { store, indexer } = setup();
    const reconcile = vi.spyOn(store, "reconcile");

    await indexer.reconcile(ORG, [ITEM, OTHER_ITEM]);

    expect(reconcile).toHaveBeenCalledWith(ORG, [ITEM, OTHER_ITEM]);
  });
});

describe("FaqKnowledgeIndexer: a failed attempt never leaves a document that looks current", () => {
  it("writes nothing when the vectors fail, and the next upsert of the same content does the work", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 3 }));
    const before = structuredClone(store.get(ITEM));
    const next = upsertItem({ revision: 4, answer: "Every day, from 8 am to 8 pm." });
    embedder.embed.mockClear();
    store.operations = [];
    embedder.embed.mockRejectedValueOnce(new Error("provider said: Every day, from 8 am"));

    await expect(indexer.upsert(ORG, next)).rejects.toBeInstanceOf(KnowledgeIndexError);

    // Nothing was written: no transaction was even opened.
    expect(store.operations).toEqual(["read"]);
    expect(store.get(ITEM)).toEqual(before);

    const result = await indexer.upsert(ORG, next);

    expect(result).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(embedder.embed).toHaveBeenCalledTimes(2);
    expect(store.get(ITEM)?.contentHash).toBe(sha256(itemContent(next)));
    expect(store.get(ITEM)?.chunks[0]?.content).toContain("Every day");
  });

  it("rolls the document back when the chunks fail, and the next upsert of the same content does the work", async () => {
    const { store, embedder, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 3 }));
    const before = structuredClone(store.get(ITEM));
    const next = upsertItem({ revision: 4, answer: "Every day, from 8 am to 8 pm." });
    embedder.embed.mockClear();
    store.operations = [];
    // The document was already written in the transaction when the chunks fail.
    store.failures.set("replaceChunks", new Error("connection lost"));

    await expect(indexer.upsert(ORG, next)).rejects.toBeInstanceOf(KnowledgeIndexError);

    expect(store.operations).toEqual([
      "read",
      "begin",
      "tx.read",
      "putDocument",
      "replaceChunks",
      "rollback",
    ]);
    // The copy is what it was: the old hash with the old chunks, never the
    // new hash with the old chunks (or with none).
    expect(store.get(ITEM)).toEqual(before);
    expect(store.get(ITEM)?.contentHash).not.toBe(sha256(itemContent(next)));

    embedder.embed.mockClear();
    const result = await indexer.upsert(ORG, next);

    // Same content as the failed attempt: the work is done again.
    expect(result).toEqual({ chunks: 1, reembedded: true, applied: true });
    expect(embedder.embed).toHaveBeenCalledTimes(1);
    expect(store.get(ITEM)?.contentHash).toBe(sha256(itemContent(next)));
    expect(store.get(ITEM)?.chunks).toHaveLength(1);
    expect(store.get(ITEM)?.chunks[0]?.content).toContain("Every day");
    expect(store.get(ITEM)?.metadata["revision"]).toBe(4);
  });

  it("a first upsert that fails in the chunks leaves no document at all", async () => {
    const { store, indexer } = setup();
    store.failures.set("replaceChunks", new Error("connection lost"));

    await expect(indexer.upsert(ORG, upsertItem())).rejects.toBeInstanceOf(KnowledgeIndexError);
    expect(store.get(ITEM)).toBeUndefined();

    expect(await indexer.upsert(ORG, upsertItem())).toEqual({
      chunks: 1,
      reembedded: true,
      applied: true,
    });
  });

  it("a delete that fails leaves the item as it was", async () => {
    const { store, indexer } = setup();
    await indexer.upsert(ORG, upsertItem({ revision: 3 }));
    const before = structuredClone(store.get(ITEM));
    store.failures.set("replaceChunks", new Error("connection lost"));

    await expect(indexer.delete(ORG, { item_id: ITEM, revision: 4 })).rejects.toBeInstanceOf(
      KnowledgeIndexError,
    );

    expect(store.get(ITEM)).toEqual(before);
    expect(await indexer.delete(ORG, { item_id: ITEM, revision: 4 })).toEqual({
      deleted: true,
      applied: true,
    });
  });
});

describe("FaqKnowledgeIndexer: what a failure says", () => {
  const MARKER = "MARKER-TEXT-OF-THE-ITEM";

  it("a failure of the embedder is embedding_failed, with the fixed sentence and the cause kept apart", async () => {
    const { embedder, indexer } = setup();
    const cause = new Error(`provider error: ${MARKER}`);
    embedder.embed.mockRejectedValueOnce(cause);

    const err = await indexer.upsert(ORG, upsertItem()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(KnowledgeIndexError);
    const failure = err as KnowledgeIndexError;
    expect(failure.code).toBe("embedding_failed");
    expect(failure.message).toBe(KNOWLEDGE_ERROR_MESSAGES.embedding_failed);
    expect(failure.message).not.toContain(MARKER);
    expect(failure.cause).toBe(cause);
  });

  it("an embedder that answers with the wrong number of vectors is embedding_failed", async () => {
    const { store, embedder, indexer } = setup({ chunker: pieceChunker(20) });
    embedder.embed.mockResolvedValueOnce([[0, 0, 0, 1]]);

    const err = await indexer.upsert(ORG, upsertItem()).catch((e: unknown) => e);

    expect((err as KnowledgeIndexError).code).toBe("embedding_failed");
    expect(store.writes()).toEqual([]);
  });

  it.each([
    ["the first read", "read"],
    ["the read inside the transaction", "tx.read"],
    ["the document write", "putDocument"],
    ["the chunk write", "replaceChunks"],
  ] as const)("a failure of the store in %s is store_failed", async (_label, operation) => {
    const { store, indexer } = setup();
    const cause = new Error(`database error near "${MARKER}"`);
    store.failures.set(operation, cause);

    const err = await indexer.upsert(ORG, upsertItem()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(KnowledgeIndexError);
    const failure = err as KnowledgeIndexError;
    expect(failure.code).toBe("store_failed");
    expect(failure.message).toBe(KNOWLEDGE_ERROR_MESSAGES.store_failed);
    expect(failure.message).not.toContain(MARKER);
    expect(failure.cause).toBe(cause);
  });

  it("a failure of the store in a delete or in a reconcile is store_failed", async () => {
    const { store, indexer } = setup();
    store.failures.set("tx.read", new Error("connection lost"));
    const onDelete = await indexer
      .delete(ORG, { item_id: ITEM, revision: 1 })
      .catch((e: unknown) => e);
    expect((onDelete as KnowledgeIndexError).code).toBe("store_failed");

    store.failures.set("reconcile", new Error("connection lost"));
    const onReconcile = await indexer.reconcile(ORG, []).catch((e: unknown) => e);
    expect((onReconcile as KnowledgeIndexError).code).toBe("store_failed");
  });

  it("an error that is neither of the embedder nor of the store is left as it is", async () => {
    const boom = new TypeError("chunker bug");
    const { indexer } = setup({
      chunker: {
        chunk() {
          throw boom;
        },
      },
    });

    await expect(indexer.upsert(ORG, upsertItem())).rejects.toBe(boom);
  });
});
