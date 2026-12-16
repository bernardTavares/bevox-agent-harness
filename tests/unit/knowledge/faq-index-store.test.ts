import { describe, expect, it, vi } from "vitest";

import { FAQ_SOURCE, PgFaqIndexStore } from "../../../src/knowledge/faq-index-store.js";

// Made-up ids: the right shape for a UUID and nothing else.
const ORG = "22222222-2222-4222-8222-222222222222";
const ITEM = "33333333-3333-4333-8333-333333333333";
const OTHER_ITEM = "55555555-5555-4555-8555-555555555555";
const VERSION = "44444444-4444-4444-8444-444444444444";

interface Call {
  sql: string;
  params: unknown[];
}

type Answer = { rows?: unknown[]; rowCount?: number } | Error;

/**
 * A pool whose client records every statement. `answers` maps a fragment of
 * SQL to what the statement returns, or to the error it fails with.
 */
function makePool(answers: Record<string, Answer> = {}) {
  const calls: Call[] = [];
  const answer = (sql: string, params: unknown[] = []) => {
    calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
    for (const [fragment, value] of Object.entries(answers)) {
      if (sql.includes(fragment)) {
        if (value instanceof Error) return Promise.reject(value);
        return Promise.resolve({ rows: [], rowCount: 0, ...value });
      }
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  const client = { query: vi.fn(answer), release: vi.fn() };
  const pool = { query: vi.fn(answer), connect: vi.fn(async () => client) };
  return { pool, client, calls, sqls: () => calls.map((c) => c.sql) };
}

function documentRow(over: Record<string, unknown> = {}) {
  return {
    // BIGSERIAL and COUNT(*) both come back from the driver as strings.
    id: "7",
    content_hash: "abc",
    metadata: { item_id: ITEM, version_id: "v", sensitive: false, category: null, revision: 3 },
    chunks: "2",
    ...over,
  };
}

describe("PgFaqIndexStore.read", () => {
  it("reads one document by organization, source faq and item id, outside any transaction", async () => {
    const { pool, calls } = makePool({ "FROM rag_documents": { rows: [documentRow()] } });
    const store = new PgFaqIndexStore(pool as never);

    const state = await store.read(ORG, ITEM);

    expect(pool.connect).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("d.organization_id = $1");
    expect(calls[0]?.sql).toContain("d.source = $2");
    expect(calls[0]?.sql).toContain("d.external_id = $3");
    expect(calls[0]?.params).toEqual([ORG, FAQ_SOURCE, ITEM]);
    expect(FAQ_SOURCE).toBe("faq");
    expect(state).toEqual({
      id: 7,
      contentHash: "abc",
      metadata: { item_id: ITEM, version_id: "v", sensitive: false, category: null, revision: 3 },
      revision: 3,
      deleted: false,
      chunks: 2,
    });
  });

  it("returns null when the copy never saw the item", async () => {
    const { pool } = makePool();
    expect(await new PgFaqIndexStore(pool as never).read(ORG, ITEM)).toBeNull();
  });

  it("reads a tombstone as deleted, with its revision", async () => {
    const { pool } = makePool({
      "FROM rag_documents": {
        rows: [
          documentRow({
            content_hash: "",
            metadata: { item_id: ITEM, revision: 5, deleted: true },
            chunks: "0",
          }),
        ],
      },
    });

    const state = await new PgFaqIndexStore(pool as never).read(ORG, ITEM);

    expect(state).toMatchObject({ deleted: true, revision: 5, chunks: 0, contentHash: "" });
  });

  it.each([
    ["no revision", { item_id: ITEM }],
    ["a revision that is not a number", { revision: "3" }],
    ["a revision that is not an integer", { revision: 1.5 }],
    ["no metadata at all", null],
  ])("holds no revision for a document with %s", async (_label, metadata) => {
    const { pool } = makePool({ "FROM rag_documents": { rows: [documentRow({ metadata })] } });

    const state = await new PgFaqIndexStore(pool as never).read(ORG, ITEM);

    expect(state?.revision).toBeNull();
    expect(state?.deleted).toBe(false);
  });
});

describe("PgFaqIndexStore.readItems", () => {
  function itemRow(over: Record<string, unknown> = {}) {
    return {
      item_id: ITEM,
      title: "What are the opening hours?",
      content: "What are the opening hours?\nhours\nMonday to Friday.",
      metadata: { item_id: ITEM, version_id: "v", sensitive: false, category: null, revision: 3 },
      // What the statement reads from the chunks of the document.
      version_id: VERSION,
      ...over,
    };
  }

  it("reads the live documents of the given items, by organization and source faq, in one statement", async () => {
    const { pool, calls } = makePool({
      "FROM rag_documents": {
        rows: [
          itemRow(),
          itemRow({
            item_id: OTHER_ITEM,
            title: "Where can I park?",
            content: "Where can I park?\nThere is a garage next door.",
            metadata: { item_id: OTHER_ITEM, sensitive: true },
            version_id: null,
          }),
        ],
      },
    });
    const store = new PgFaqIndexStore(pool as never);

    const items = await store.readItems(ORG, [ITEM, OTHER_ITEM]);

    expect(pool.connect).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("d.organization_id = $1");
    expect(calls[0]?.sql).toContain("d.source = $2");
    expect(calls[0]?.sql).toContain("d.external_id = ANY($3::text[])");
    expect(calls[0]?.params).toEqual([ORG, FAQ_SOURCE, [ITEM, OTHER_ITEM]]);
    expect(items).toEqual([
      {
        itemId: ITEM,
        question: "What are the opening hours?",
        content: "What are the opening hours?\nhours\nMonday to Friday.",
        sensitive: false,
        versionId: VERSION,
      },
      {
        itemId: OTHER_ITEM,
        question: "Where can I park?",
        content: "Where can I park?\nThere is a garage next door.",
        sensitive: true,
        versionId: null,
      },
    ]);
  });

  it("reads the version of an item from the metadata of its chunks, in the same statement", async () => {
    const { pool, calls } = makePool({ "FROM rag_documents": { rows: [itemRow()] } });

    const items = await new PgFaqIndexStore(pool as never).readItems(ORG, [ITEM]);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("c.metadata->>'version_id'");
    expect(calls[0]?.sql).toContain("FROM rag_chunks c WHERE c.document_id = d.id) AS version_id");
    // The version the chunks carry, not the one of the document row.
    expect(items[0]?.versionId).toBe(VERSION);
  });

  it.each([
    ["no version at all", null],
    ["a version that is not text", 7],
    ["an empty version", ""],
  ])("an item whose chunks carry %s has no version", async (_label, version) => {
    const { pool } = makePool({
      "FROM rag_documents": { rows: [itemRow({ version_id: version })] },
    });

    const items = await new PgFaqIndexStore(pool as never).readItems(ORG, [ITEM]);

    expect(items[0]?.versionId).toBeNull();
  });

  it("only reads a document that has chunks: a tombstone has none", async () => {
    const { pool, calls } = makePool();

    expect(await new PgFaqIndexStore(pool as never).readItems(ORG, [ITEM])).toEqual([]);
    expect(calls[0]?.sql).toContain(
      "EXISTS (SELECT 1 FROM rag_chunks c WHERE c.document_id = d.id)",
    );
  });

  it("asks the database nothing for an empty list", async () => {
    const { pool, calls } = makePool();

    expect(await new PgFaqIndexStore(pool as never).readItems(ORG, [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["no metadata at all", null],
    ["no sensitive key", { item_id: ITEM }],
    ["a sensitive that is not the boolean true", { sensitive: "true" }],
  ])("an item with %s is not sensitive", async (_label, metadata) => {
    const { pool } = makePool({ "FROM rag_documents": { rows: [itemRow({ metadata })] } });

    const items = await new PgFaqIndexStore(pool as never).readItems(ORG, [ITEM]);

    expect(items[0]?.sensitive).toBe(false);
  });

  it("a document with no title has an empty question", async () => {
    const { pool } = makePool({ "FROM rag_documents": { rows: [itemRow({ title: null })] } });

    const items = await new PgFaqIndexStore(pool as never).readItems(ORG, [ITEM]);

    expect(items[0]?.question).toBe("");
  });

  it("passes the error of the database on", async () => {
    const boom = new Error("connection lost");
    const { pool } = makePool({ "FROM rag_documents": boom });

    await expect(new PgFaqIndexStore(pool as never).readItems(ORG, [ITEM])).rejects.toBe(boom);
  });
});

describe("PgFaqIndexStore.readQuestions", () => {
  it("reads the titles of the live documents of the organization, source faq, in one statement", async () => {
    const { pool, calls } = makePool({
      "FROM rag_documents": {
        rows: [{ title: "Where can I park?" }, { title: "What are the opening hours?" }],
      },
    });
    const store = new PgFaqIndexStore(pool as never);

    const questions = await store.readQuestions(ORG, 60);

    expect(pool.connect).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("SELECT d.title FROM rag_documents d");
    expect(calls[0]?.sql).toContain("d.organization_id = $1");
    expect(calls[0]?.sql).toContain("d.source = $2");
    expect(calls[0]?.sql).toContain("LIMIT $3");
    expect(calls[0]?.params).toEqual([ORG, FAQ_SOURCE, 60]);
    // In the order the database gave them: the ones written last first.
    expect(calls[0]?.sql).toContain("ORDER BY d.updated_at DESC, d.id DESC");
    expect(questions).toEqual(["Where can I park?", "What are the opening hours?"]);
  });

  it("only reads a document that has chunks and a title: a tombstone has neither", async () => {
    const { pool, calls } = makePool();

    expect(await new PgFaqIndexStore(pool as never).readQuestions(ORG, 60)).toEqual([]);
    expect(calls[0]?.sql).toContain(
      "EXISTS (SELECT 1 FROM rag_chunks c WHERE c.document_id = d.id)",
    );
    expect(calls[0]?.sql).toContain("d.title IS NOT NULL");
    expect(calls[0]?.sql).toContain("d.title <> ''");
  });

  it("reads the text of the items of no one: only the titles are selected", async () => {
    const { pool, calls } = makePool();

    await new PgFaqIndexStore(pool as never).readQuestions(ORG, 60);

    expect(calls[0]?.sql).not.toContain("d.content");
    expect(calls[0]?.sql).not.toContain("d.metadata");
  });

  it.each([0, -1, 1.5, Number.NaN])(
    "asks the database nothing for a limit of %s",
    async (limit) => {
      const { pool, calls } = makePool();

      expect(await new PgFaqIndexStore(pool as never).readQuestions(ORG, limit)).toEqual([]);
      expect(calls).toHaveLength(0);
    },
  );

  it("passes the error of the database on", async () => {
    const boom = new Error("connection lost");
    const { pool } = makePool({ "FROM rag_documents": boom });

    await expect(new PgFaqIndexStore(pool as never).readQuestions(ORG, 60)).rejects.toBe(boom);
  });
});

describe("PgFaqIndexStore.withItem", () => {
  it("runs the work in one transaction on one client, under a lock of the organization and the item", async () => {
    const { pool, client, calls, sqls } = makePool({
      "RETURNING id": { rows: [{ id: "7" }] },
      "FROM rag_documents": { rows: [documentRow()] },
    });
    const store = new PgFaqIndexStore(pool as never);

    const result = await store.withItem(ORG, ITEM, async (tx) => {
      const state = await tx.read();
      const id = await tx.putDocument({
        title: "A question?",
        content: "A question?\nAn answer.",
        contentHash: "hash",
        metadata: { item_id: ITEM, revision: 4 },
      });
      return { state, id };
    });

    expect(result.id).toBe(7);
    expect(result.state?.revision).toBe(3);
    // Nothing ran on the pool itself: every statement is on the one client.
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(sqls()[0]).toBe("BEGIN");
    expect(sqls()[1]).toContain("pg_advisory_xact_lock");
    expect(calls[1]?.params).toEqual([`faq:${ORG}`, ITEM]);
    expect(sqls()[2]).toContain("FROM rag_documents");
    expect(sqls()[3]).toContain("INSERT INTO rag_documents");
    expect(sqls()[4]).toBe("COMMIT");
    expect(sqls()).toHaveLength(5);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("uses a lock that ends with the transaction, never a session lock", async () => {
    const { pool, sqls } = makePool();
    await new PgFaqIndexStore(pool as never).withItem(ORG, ITEM, async () => undefined);

    const lock = sqls()[1] ?? "";
    expect(lock).toContain("pg_advisory_xact_lock(");
    expect(lock).not.toMatch(/pg_advisory_lock\(/);
  });

  it("rolls back, releases the client and passes the error on when the work throws", async () => {
    const { pool, client, sqls } = makePool();
    const boom = new Error("work failed");

    await expect(
      new PgFaqIndexStore(pool as never).withItem(ORG, ITEM, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    expect(sqls()).toEqual(["BEGIN", expect.stringContaining("pg_advisory_xact_lock"), "ROLLBACK"]);
    expect(sqls()).not.toContain("COMMIT");
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("rolls back when a statement of the work fails after the document was written", async () => {
    const { pool, client, sqls } = makePool({
      "RETURNING id": { rows: [{ id: "7" }] },
      "INSERT INTO rag_chunks": new Error("vector has the wrong dimensions"),
    });

    await expect(
      new PgFaqIndexStore(pool as never).withItem(ORG, ITEM, async (tx) => {
        const id = await tx.putDocument({
          title: "A question?",
          content: "text",
          contentHash: "hash",
          metadata: {},
        });
        await tx.replaceChunks(id, [
          { content: "text", tokenCount: 1, embedding: [1], embeddingModel: "m", metadata: {} },
        ]);
      }),
    ).rejects.toThrow("wrong dimensions");

    // The document write and the chunk write are in the same transaction: the
    // rollback undoes both.
    expect(sqls().at(-1)).toBe("ROLLBACK");
    expect(sqls()).not.toContain("COMMIT");
    expect(sqls().filter((sql) => sql === "BEGIN")).toHaveLength(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("still passes the first error on when the rollback itself fails", async () => {
    const { pool, client } = makePool({ ROLLBACK: new Error("connection is gone") });
    const boom = new Error("work failed");

    await expect(
      new PgFaqIndexStore(pool as never).withItem(ORG, ITEM, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

describe("PgFaqIndexStore: the statements of a transaction", () => {
  async function inTransaction(
    answers: Record<string, Answer>,
    work: Parameters<PgFaqIndexStore["withItem"]>[2],
  ) {
    const made = makePool(answers);
    await new PgFaqIndexStore(made.pool as never).withItem(ORG, ITEM, work);
    // Without BEGIN, the lock and COMMIT.
    return made.calls.slice(2, -1);
  }

  it("putDocument inserts or updates the one document of the item", async () => {
    const calls = await inTransaction({ "RETURNING id": { rows: [{ id: "12" }] } }, async (tx) => {
      expect(
        await tx.putDocument({
          title: "A question?",
          content: "A question?\nAn answer.",
          contentHash: "hash",
          metadata: { item_id: ITEM, revision: 4 },
        }),
      ).toBe(12);
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("INSERT INTO rag_documents");
    expect(calls[0]?.sql).toContain("ON CONFLICT (organization_id, source, external_id) DO UPDATE");
    expect(calls[0]?.sql).toContain("content_hash = EXCLUDED.content_hash");
    expect(calls[0]?.sql).toContain("metadata = EXCLUDED.metadata");
    expect(calls[0]?.params).toEqual([
      ORG,
      FAQ_SOURCE,
      ITEM,
      "A question?",
      "A question?\nAn answer.",
      "hash",
      JSON.stringify({ item_id: ITEM, revision: 4 }),
    ]);
  });

  it("putDocument writes a tombstone as it is given: no title, empty text", async () => {
    const calls = await inTransaction({ "RETURNING id": { rows: [{ id: "12" }] } }, async (tx) => {
      await tx.putDocument({
        title: null,
        content: "",
        contentHash: "",
        metadata: { item_id: ITEM, revision: 5, deleted: true },
      });
    });

    expect(calls[0]?.params.slice(3, 6)).toEqual([null, "", ""]);
  });

  it("replaceChunks deletes the chunks of the document and inserts the new ones, in order", async () => {
    const calls = await inTransaction({}, async (tx) => {
      await tx.replaceChunks(12, [
        {
          content: "first",
          tokenCount: 2,
          embedding: [0.1, 0.2],
          embeddingModel: "model-a",
          metadata: { item_id: ITEM, sensitive: true },
        },
        {
          content: "second",
          tokenCount: 3,
          embedding: [0.3, 0.4],
          embeddingModel: "model-a",
          metadata: { item_id: ITEM, sensitive: true },
        },
      ]);
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]?.sql).toBe(
      "DELETE FROM rag_chunks WHERE document_id = $1 AND organization_id = $2",
    );
    expect(calls[0]?.params).toEqual([12, ORG]);
    expect(calls[1]?.sql).toContain("INSERT INTO rag_chunks");
    expect(calls[1]?.sql).toContain("$6::vector");
    expect(calls[1]?.params).toEqual([
      12,
      ORG,
      0,
      "first",
      2,
      "[0.1,0.2]",
      "model-a",
      JSON.stringify({ item_id: ITEM, sensitive: true }),
    ]);
    expect(calls[2]?.params.slice(0, 4)).toEqual([12, ORG, 1, "second"]);
  });

  it("replaceChunks with no chunks only deletes", async () => {
    const calls = await inTransaction({}, async (tx) => {
      await tx.replaceChunks(12, []);
    });

    expect(calls.map((c) => c.sql)).toEqual([
      "DELETE FROM rag_chunks WHERE document_id = $1 AND organization_id = $2",
    ]);
  });

  it("setDocumentMetadata and setChunkMetadata touch only the metadata, within the organization", async () => {
    const calls = await inTransaction({}, async (tx) => {
      await tx.setDocumentMetadata(12, { item_id: ITEM, revision: 6 });
      await tx.setChunkMetadata(12, { item_id: ITEM, sensitive: true });
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.sql).toBe(
      "UPDATE rag_documents SET metadata = $1::jsonb, updated_at = NOW() WHERE id = $2 AND organization_id = $3 AND source = $4",
    );
    expect(calls[0]?.params).toEqual([
      JSON.stringify({ item_id: ITEM, revision: 6 }),
      12,
      ORG,
      FAQ_SOURCE,
    ]);
    expect(calls[1]?.sql).toBe(
      "UPDATE rag_chunks SET metadata = $1::jsonb WHERE document_id = $2 AND organization_id = $3",
    );
    expect(calls[1]?.params).toEqual([JSON.stringify({ item_id: ITEM, sensitive: true }), 12, ORG]);
  });
});

describe("PgFaqIndexStore.reconcile", () => {
  it("deletes what is not in keep and forgets the revision of what is, in one transaction", async () => {
    const { pool, client, calls, sqls } = makePool({
      "DELETE FROM rag_documents": { rowCount: 3 },
    });
    const store = new PgFaqIndexStore(pool as never);

    const removed = await store.reconcile(ORG, [ITEM, OTHER_ITEM]);

    expect(removed).toBe(3);
    expect(pool.query).not.toHaveBeenCalled();
    expect(sqls()[0]).toBe("BEGIN");
    // One reconcile of an organization at a time.
    expect(sqls()[1]).toContain("pg_advisory_xact_lock");
    expect(calls[1]?.params).toEqual([`faq:${ORG}`]);

    // Only the faq documents of this organization; a document with no
    // external id is not in keep either.
    expect(sqls()[2]).toContain("DELETE FROM rag_documents");
    expect(sqls()[2]).toContain("organization_id = $1");
    expect(sqls()[2]).toContain("source = $2");
    expect(sqls()[2]).toContain("external_id IS NULL OR external_id <> ALL($3::text[])");
    expect(calls[2]?.params).toEqual([ORG, FAQ_SOURCE, [ITEM, OTHER_ITEM]]);

    expect(sqls()[3]).toContain("UPDATE rag_documents");
    expect(sqls()[3]).toContain("metadata - 'revision'");
    expect(sqls()[3]).toContain("organization_id = $1");
    expect(sqls()[3]).toContain("source = $2");
    expect(sqls()[3]).toContain("external_id = ANY($3::text[])");
    expect(calls[3]?.params).toEqual([ORG, FAQ_SOURCE, [ITEM, OTHER_ITEM]]);

    expect(sqls()[4]).toBe("COMMIT");
    expect(sqls()).toHaveLength(5);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("an empty keep removes every faq document of the organization", async () => {
    const { pool, calls } = makePool({ "DELETE FROM rag_documents": { rowCount: 2 } });

    expect(await new PgFaqIndexStore(pool as never).reconcile(ORG, [])).toBe(2);
    expect(calls[2]?.params).toEqual([ORG, FAQ_SOURCE, []]);
  });

  it("rolls back and releases the client when a statement fails", async () => {
    const boom = new Error("connection lost");
    const { pool, client, sqls } = makePool({ "UPDATE rag_documents": boom });

    await expect(new PgFaqIndexStore(pool as never).reconcile(ORG, [ITEM])).rejects.toBe(boom);

    expect(sqls().at(-1)).toBe("ROLLBACK");
    expect(sqls()).not.toContain("COMMIT");
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
