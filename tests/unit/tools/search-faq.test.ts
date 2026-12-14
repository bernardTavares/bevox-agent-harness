import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The minimum score of the process (`RAG_MIN_SCORE`) as the tool reads it. */
const envMock = vi.hoisted(() => ({ ragMinScore: 0.5 }));
vi.mock("../../../src/config/env.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/config/env.js")>(
    "../../../src/config/env.js",
  );
  return {
    ...actual,
    getEnv: () => ({ ...actual.getEnv(), RAG_MIN_SCORE: envMock.ragMinScore }),
  };
});

// SKILLS-05 Phase 3: legacy per-tool wrapper deleted; logic lives in the skill impl.
import {
  execute,
  SEARCH_FAQ_SCHEMA_VERSION,
} from "../../../src/skills-builtin/knowledge/search-faq/search-faq.impl.js";
import { resetRetrieverForTests, setRetriever } from "../../../src/rag/registry.js";
import type { AgentExecutionContext } from "../../../src/agents/execution-context.js";
import {
  KNOWLEDGE_GAP_QUERY_MAX,
  newKnowledgeSignals,
  type KnowledgeSignals,
} from "../../../src/knowledge/signals.js";
import type { Retriever, RetrievedChunk } from "../../../src/rag/types.js";

function makeContext(): AgentExecutionContext {
  return {
    executionId: "exec-1",
    organizationId: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b",
    conversationKey: "conv-1",
    db: { query: vi.fn() } as never,
    logger: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as never,
    llmClient: { complete: async () => ({ content: "", model: "fake" }) },
  };
}

function mockRetriever(impl: Retriever["retrieve"]): Retriever {
  return { retrieve: impl };
}

describe("search-faq skill execute (RAG)", () => {
  beforeEach(() => {
    resetRetrieverForTests();
  });
  afterEach(() => {
    resetRetrieverForTests();
  });

  it("returns INVALID_PARAMS when query is missing", async () => {
    const ctx = makeContext();
    const result = await execute({}, ctx);
    expect(result.success).toBe(false);
    expect(result.error).toBe("INVALID_PARAMS");
  });

  it("returns degraded:true when no retriever is wired", async () => {
    const ctx = makeContext();
    const result = await execute({ query: "como cancelar?" }, ctx);
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      schema_version: SEARCH_FAQ_SCHEMA_VERSION,
      degraded: true,
      sensitive: false,
      results: [],
    });
  });

  it("maps retrieved chunks into v2 result schema", async () => {
    const fixture: RetrievedChunk[] = [
      {
        chunkId: 11,
        documentId: 101,
        content: "Para cancelar, abra o app.",
        score: 0.91,
        source: "faq",
        title: "Como cancelar",
        metadata: {},
      },
      {
        chunkId: 12,
        documentId: 102,
        content: "Reagendamentos são pelo suporte.",
        score: 0.64,
        source: "faq",
        title: "Reagendamento",
        metadata: {},
      },
    ];
    const retrieve = vi.fn(async () => fixture);
    setRetriever(mockRetriever(retrieve));

    const ctx = makeContext();
    const result = await execute({ query: "cancelar", limit: 5 }, ctx);

    expect(result.success).toBe(true);
    const data = result.data as { schema_version: number; degraded: boolean; results: unknown[] };
    expect(data.schema_version).toBe(SEARCH_FAQ_SCHEMA_VERSION);
    expect(data.degraded).toBe(false);
    expect(data.results).toHaveLength(2);
    // Backward-compat alias: `id` mirrors chunkId so v1 consumers don't break.
    const first = data.results[0] as { id: number; chunkId: number; score: number; content: string };
    expect(first.id).toBe(11);
    expect(first.chunkId).toBe(11);
    expect(first.score).toBeCloseTo(0.91);
    expect(first.content).toContain("cancelar");

    // Account scoping: retriever was called with the context's organizationId.
    expect(retrieve).toHaveBeenCalledOnce();
    expect(retrieve.mock.calls[0]?.[0]?.organizationId).toBe("018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b");
    expect(retrieve.mock.calls[0]?.[0]?.source).toBe("faq");
  });

  it("clamps limit into [1, 20]", async () => {
    const retrieve = vi.fn(async () => []);
    setRetriever(mockRetriever(retrieve));
    const ctx = makeContext();
    await execute({ query: "x", limit: 9999 }, ctx);
    expect(retrieve.mock.calls[0]?.[0]?.topK).toBe(20);
    await execute({ query: "x", limit: -10 }, ctx);
    expect(retrieve.mock.calls[1]?.[0]?.topK).toBe(1);
  });

  it("returns degraded:true when schema is not applied (graceful)", async () => {
    setRetriever(
      mockRetriever(async () => {
        throw new Error('relation "rag_chunks" does not exist');
      }),
    );
    const ctx = makeContext();
    const result = await execute({ query: "x" }, ctx);
    expect(result.success).toBe(true);
    expect((result.data as { degraded: boolean }).degraded).toBe(true);
  });

  it("returns RAG_FAILURE on unexpected errors", async () => {
    setRetriever(
      mockRetriever(async () => {
        throw new Error("connection refused");
      }),
    );
    const ctx = makeContext();
    const result = await execute({ query: "x" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error).toBe("RAG_FAILURE");
    expect(result.detail).toContain("connection refused");
  });
});

describe("search-faq: sensitive items and searches that find nothing", () => {
  const SECRET = "Refunds above the limit need the manager's code.";
  const SECRET_TITLE = "Refund exceptions";
  const OPEN = "We open at 10am, Monday to Saturday.";
  const QUERY = "can I get a refund above the limit?";

  /** Metadata as the indexer writes it for a FAQ item. */
  function itemMetadata(sensitive: boolean) {
    return {
      item_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a01",
      version_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a02",
      sensitive,
      category: null,
    };
  }
  const SENSITIVE_CHUNK: RetrievedChunk = {
    chunkId: 21,
    documentId: 9,
    content: SECRET,
    score: 0.8,
    source: "faq",
    title: SECRET_TITLE,
    metadata: itemMetadata(true),
  };
  const OPEN_CHUNK: RetrievedChunk = {
    chunkId: 7,
    documentId: 3,
    content: OPEN,
    score: 0.9,
    source: "faq",
    title: "Opening hours",
    metadata: itemMetadata(false),
  };

  interface Data {
    schema_version: number;
    degraded: boolean;
    sensitive: boolean;
    results: unknown[];
  }

  /** A context with the signals of an execution and a logger that keeps what it is given. */
  function makeSignalsContext(): {
    ctx: AgentExecutionContext;
    signals: KnowledgeSignals;
    logged: unknown[][];
  } {
    const signals = newKnowledgeSignals();
    const logged: unknown[][] = [];
    const keep = (...args: unknown[]) => {
      logged.push(args);
    };
    const ctx: AgentExecutionContext = {
      ...makeContext(),
      logger: { info: keep, debug: keep, warn: keep, error: keep, trace: keep } as never,
      knowledgeSignals: signals,
    };
    return { ctx, signals, logged };
  }

  beforeEach(() => {
    resetRetrieverForTests();
    envMock.ragMinScore = 0.5;
  });
  afterEach(() => {
    resetRetrieverForTests();
    envMock.ragMinScore = 0.5;
  });

  describe("the cut of the sensitive mark is the process's, not the one the model asks for", () => {
    /** What the retriever was asked, and a list it answers with whatever the cut. */
    function retrieverReturning(chunks: RetrievedChunk[]) {
      const retrieve = vi.fn(async () => chunks);
      setRetriever(mockRetriever(retrieve));
      return retrieve;
    }
    function askedMinScore(retrieve: ReturnType<typeof retrieverReturning>): unknown {
      return (retrieve.mock.calls[0] as unknown as [{ minScore?: number }])[0].minScore;
    }

    it("a model that lowers minScore does not widen the mark: the sensitive chunk below the cut is dropped, the rest is returned", async () => {
      retrieverReturning([
        { ...OPEN_CHUNK, score: 0.3 },
        { ...SENSITIVE_CHUNK, score: 0.2 },
      ]);
      const { ctx, signals, logged } = makeSignalsContext();

      const result = await execute({ query: QUERY, minScore: 0 }, ctx);

      expect(result.data).toEqual({
        schema_version: SEARCH_FAQ_SCHEMA_VERSION,
        degraded: false,
        sensitive: false,
        results: [
          {
            id: 7,
            chunkId: 7,
            documentId: 3,
            content: OPEN,
            title: "Opening hours",
            score: 0.3,
          },
        ],
      });
      expect(signals).toEqual({ gaps: [], sensitive: false });
      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(JSON.stringify(result)).not.toContain(SECRET_TITLE);
      // Dropped without a word: nothing is logged about it.
      expect(logged).toEqual([]);
    });

    it("a sensitive chunk below the cut is never returned, whatever its rank", async () => {
      retrieverReturning([
        { ...SENSITIVE_CHUNK, score: 0.45 },
        { ...OPEN_CHUNK, score: 0.4 },
      ]);
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY, minScore: 0.1 }, ctx);

      const data = result.data as Data;
      expect(data.sensitive).toBe(false);
      expect((data.results as Array<{ chunkId: number }>).map((r) => r.chunkId)).toEqual([7]);
      expect(signals.sensitive).toBe(false);
    });

    it.each([
      ["exactly at the cut", 0.5],
      ["above the cut", 0.8],
    ])(
      "a sensitive chunk %s marks, even when the model asked for a lower one",
      async (_l, score) => {
        retrieverReturning([
          { ...OPEN_CHUNK, score: 0.9 },
          { ...SENSITIVE_CHUNK, score },
        ]);
        const { ctx, signals } = makeSignalsContext();

        const result = await execute({ query: QUERY, minScore: 0 }, ctx);

        expect(result.data).toEqual({
          schema_version: SEARCH_FAQ_SCHEMA_VERSION,
          degraded: false,
          sensitive: true,
          results: [],
        });
        expect(signals.sensitive).toBe(true);
        expect(signals.gaps).toEqual([]);
      },
    );

    it("only a sensitive chunk below the cut: an ordinary empty search, with its gap", async () => {
      retrieverReturning([{ ...SENSITIVE_CHUNK, score: 0.2 }]);
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY, minScore: 0 }, ctx);

      expect(result.data).toEqual({
        schema_version: SEARCH_FAQ_SCHEMA_VERSION,
        degraded: false,
        sensitive: false,
        results: [],
      });
      expect(signals.sensitive).toBe(false);
      // The dropped chunk leaves no trace, not even its score.
      expect(signals.gaps).toEqual([{ mode: "tool", query: QUERY, best_score: null }]);
    });

    it("a model that raises minScore does not narrow the mark: the search still sees down to the process's cut", async () => {
      const retrieve = retrieverReturning([{ ...SENSITIVE_CHUNK, score: 0.7 }]);
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY, minScore: 0.95 }, ctx);

      expect(askedMinScore(retrieve)).toBe(0.5);
      expect((result.data as Data).sensitive).toBe(true);
      expect((result.data as Data).results).toEqual([]);
      expect(signals.sensitive).toBe(true);
    });

    it("asks the retriever for the lower of the two cuts", async () => {
      const retrieve = retrieverReturning([]);
      const ctx = makeContext();

      await execute({ query: QUERY }, ctx);
      await execute({ query: QUERY, minScore: 0.2 }, ctx);
      await execute({ query: QUERY, minScore: 0.9 }, ctx);

      const asked = retrieve.mock.calls.map(
        (call) => (call as unknown as [{ minScore?: number }])[0].minScore,
      );
      expect(asked).toEqual([0.5, 0.2, 0.5]);
    });

    it("still returns to the model only what reached the minScore it asked for", async () => {
      retrieverReturning([
        { ...OPEN_CHUNK, score: 0.96 },
        { ...OPEN_CHUNK, chunkId: 8, score: 0.7 },
      ]);
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY, minScore: 0.95 }, ctx);

      const data = result.data as Data;
      expect((data.results as Array<{ chunkId: number }>).map((r) => r.chunkId)).toEqual([7]);
      expect(signals).toEqual({ gaps: [], sensitive: false });
    });

    it("a search the model's own minScore left empty is a gap, with the best score it saw", async () => {
      retrieverReturning([
        { ...OPEN_CHUNK, score: 0.6 },
        { ...OPEN_CHUNK, chunkId: 8, score: 0.7 },
      ]);
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY, minScore: 0.95 }, ctx);

      expect((result.data as Data).results).toEqual([]);
      expect((result.data as Data).sensitive).toBe(false);
      expect(signals.gaps).toEqual([{ mode: "tool", query: QUERY, best_score: 0.7 }]);
    });

    it("uses the process's cut when the model passes no minScore, or one that is not a number", async () => {
      const retrieve = retrieverReturning([]);
      const ctx = makeContext();

      await execute({ query: QUERY, minScore: "0" }, ctx);
      await execute({ query: QUERY, minScore: Number.NaN }, ctx);
      await execute({ query: QUERY, minScore: null }, ctx);

      const asked = retrieve.mock.calls.map(
        (call) => (call as unknown as [{ minScore?: number }])[0].minScore,
      );
      expect(asked).toEqual([0.5, 0.5, 0.5]);
    });

    describe("with another minimum score configured for the process (RAG_MIN_SCORE)", () => {
      beforeEach(() => {
        envMock.ragMinScore = 0.7;
      });

      it("is the cut of the mark", async () => {
        retrieverReturning([{ ...SENSITIVE_CHUNK, score: 0.6 }]);
        const below = makeSignalsContext();
        const dropped = await execute({ query: QUERY, minScore: 0.1 }, below.ctx);
        expect((dropped.data as Data).sensitive).toBe(false);
        expect((dropped.data as Data).results).toEqual([]);
        expect(below.signals.sensitive).toBe(false);

        retrieverReturning([{ ...SENSITIVE_CHUNK, score: 0.7 }]);
        const at = makeSignalsContext();
        const marked = await execute({ query: QUERY, minScore: 0.1 }, at.ctx);
        expect((marked.data as Data).sensitive).toBe(true);
        expect(at.signals.sensitive).toBe(true);
      });

      it("is the default of the search when the model passes none", async () => {
        const retrieve = retrieverReturning([
          { ...OPEN_CHUNK, score: 0.75 },
          { ...OPEN_CHUNK, chunkId: 8, score: 0.6 },
        ]);
        const { ctx } = makeSignalsContext();

        const result = await execute({ query: QUERY }, ctx);

        expect(askedMinScore(retrieve)).toBe(0.7);
        const results = (result.data as Data).results as Array<{ chunkId: number }>;
        expect(results.map((r) => r.chunkId)).toEqual([7]);
      });
    });
  });

  describe("a returned chunk is sensitive", () => {
    it("returns no content at all, says so, and marks the execution", async () => {
      setRetriever(mockRetriever(async () => [SENSITIVE_CHUNK]));
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY }, ctx);

      expect(result).toEqual({
        success: true,
        data: {
          schema_version: SEARCH_FAQ_SCHEMA_VERSION,
          degraded: false,
          sensitive: true,
          results: [],
        },
      });
      expect(signals.sensitive).toBe(true);
    });

    it("returns nothing of a mixed list either: the chunk that is not sensitive is withheld too", async () => {
      setRetriever(mockRetriever(async () => [OPEN_CHUNK, SENSITIVE_CHUNK]));
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY }, ctx);

      const data = result.data as Data;
      expect(data.results).toEqual([]);
      expect(data.sensitive).toBe(true);
      expect(data.degraded).toBe(false);
      expect(signals.sensitive).toBe(true);
      const text = JSON.stringify(result);
      for (const withheld of [SECRET, SECRET_TITLE, OPEN, "Opening hours"]) {
        expect(text).not.toContain(withheld);
      }
    });

    it("is not a gap: the base had a match", async () => {
      setRetriever(mockRetriever(async () => [SENSITIVE_CHUNK]));
      const { ctx, signals } = makeSignalsContext();

      await execute({ query: QUERY }, ctx);

      expect(signals.gaps).toEqual([]);
    });

    it("withholds the content from a caller that has no signals (a context outside an execution)", async () => {
      setRetriever(mockRetriever(async () => [SENSITIVE_CHUNK]));
      const ctx = makeContext();
      expect(ctx.knowledgeSignals).toBeUndefined();

      const result = await execute({ query: QUERY }, ctx);

      const data = result.data as Data;
      expect(data.sensitive).toBe(true);
      expect(data.results).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(SECRET);
    });

    it("logs which sources matched by id and score, never the query or the content", async () => {
      setRetriever(mockRetriever(async () => [OPEN_CHUNK, SENSITIVE_CHUNK]));
      const { ctx, logged } = makeSignalsContext();

      await execute({ query: QUERY }, ctx);

      const text = JSON.stringify(logged);
      expect(text).toContain('"document_id":9');
      expect(text).toContain('"chunk_id":21');
      for (const withheld of [QUERY, SECRET, SECRET_TITLE, OPEN]) {
        expect(text).not.toContain(withheld);
      }
    });

    it.each([
      ["a document ingested by hand (no metadata fields)", {}],
      ["an item that is not sensitive", itemMetadata(false)],
      ["a mark that is the text true", { sensitive: "true" }],
    ])("returns %s as an ordinary result", async (_label, metadata) => {
      setRetriever(mockRetriever(async () => [{ ...OPEN_CHUNK, metadata }]));
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: "opening hours" }, ctx);

      const data = result.data as Data;
      expect(data.sensitive).toBe(false);
      expect(data.results).toHaveLength(1);
      expect(signals).toEqual({ gaps: [], sensitive: false });
    });
  });

  describe("the search finds nothing and the base is up", () => {
    it("records a gap with the query, and the output says it is not sensitive", async () => {
      setRetriever(mockRetriever(async () => []));
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY }, ctx);

      expect(result.data).toEqual({
        schema_version: SEARCH_FAQ_SCHEMA_VERSION,
        degraded: false,
        sensitive: false,
        results: [],
      });
      expect(signals.gaps).toEqual([{ mode: "tool", query: QUERY, best_score: null }]);
      expect(signals.sensitive).toBe(false);
    });

    it("records one gap per search, up to the maximum, with the query cut to the limit", async () => {
      setRetriever(mockRetriever(async () => []));
      const { ctx, signals } = makeSignalsContext();

      await execute({ query: "q".repeat(KNOWLEDGE_GAP_QUERY_MAX + 200) }, ctx);
      for (let i = 0; i < 7; i++) await execute({ query: `question ${i}` }, ctx);

      expect(signals.gaps).toHaveLength(5);
      expect(signals.gaps[0]?.query).toHaveLength(KNOWLEDGE_GAP_QUERY_MAX);
      expect(signals.gaps.every((gap) => gap.mode === "tool" && gap.best_score === null)).toBe(
        true,
      );
    });

    it("works without signals", async () => {
      setRetriever(mockRetriever(async () => []));
      const result = await execute({ query: QUERY }, makeContext());
      expect((result.data as Data).results).toEqual([]);
      expect((result.data as Data).sensitive).toBe(false);
    });

    it("does not log the query", async () => {
      setRetriever(mockRetriever(async () => []));
      const { ctx, logged } = makeSignalsContext();

      await execute({ query: QUERY }, ctx);

      expect(JSON.stringify(logged)).not.toContain(QUERY);
    });
  });

  describe("the base is not up, or the search fails", () => {
    it("records nothing when no retriever is wired (degraded)", async () => {
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY }, ctx);

      expect((result.data as Data).degraded).toBe(true);
      expect((result.data as Data).sensitive).toBe(false);
      expect(signals).toEqual({ gaps: [], sensitive: false });
    });

    it("records nothing when the schema is not applied (degraded)", async () => {
      setRetriever(
        mockRetriever(async () => {
          throw new Error('relation "rag_chunks" does not exist');
        }),
      );
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY }, ctx);

      expect(result.data).toEqual({
        schema_version: SEARCH_FAQ_SCHEMA_VERSION,
        degraded: true,
        sensitive: false,
        results: [],
      });
      expect(signals).toEqual({ gaps: [], sensitive: false });
    });

    it("records nothing when the search fails", async () => {
      setRetriever(
        mockRetriever(async () => {
          throw new Error("connection refused");
        }),
      );
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: QUERY }, ctx);

      expect(result.success).toBe(false);
      expect(signals).toEqual({ gaps: [], sensitive: false });
    });

    it("records nothing for a call without a query", async () => {
      setRetriever(mockRetriever(async () => []));
      const { ctx, signals } = makeSignalsContext();

      await execute({}, ctx);

      expect(signals).toEqual({ gaps: [], sensitive: false });
    });
  });

  describe("the search finds something", () => {
    it("returns the results, not sensitive, and records nothing", async () => {
      setRetriever(mockRetriever(async () => [OPEN_CHUNK]));
      const { ctx, signals } = makeSignalsContext();

      const result = await execute({ query: "opening hours" }, ctx);

      const data = result.data as Data;
      expect(data.sensitive).toBe(false);
      expect(data.results).toEqual([
        {
          id: 7,
          chunkId: 7,
          documentId: 3,
          content: OPEN,
          title: "Opening hours",
          score: 0.9,
        },
      ]);
      expect(signals).toEqual({ gaps: [], sensitive: false });
    });
  });
});
