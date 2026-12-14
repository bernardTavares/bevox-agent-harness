import { describe, expect, it } from "vitest";

import {
  KNOWLEDGE_GAPS_MAX,
  KNOWLEDGE_GAP_QUERY_MAX,
  SENSITIVE_HANDOFF_REASON,
  isSensitiveChunk,
  newKnowledgeSignals,
  recordGap,
  type KnowledgeGap,
} from "../../../src/knowledge/signals.js";

function gap(over: Partial<KnowledgeGap> = {}): KnowledgeGap {
  return { mode: "tool", query: "do you take credit cards?", best_score: null, ...over };
}

describe("newKnowledgeSignals", () => {
  it("starts with no gap and not sensitive", () => {
    expect(newKnowledgeSignals()).toEqual({ gaps: [], sensitive: false });
  });

  it("gives every execution its own list", () => {
    const first = newKnowledgeSignals();
    const second = newKnowledgeSignals();
    recordGap(first, gap());
    expect(second.gaps).toEqual([]);
  });
});

describe("recordGap", () => {
  it("adds the gap with its three fields", () => {
    const signals = newKnowledgeSignals();
    recordGap(signals, gap({ mode: "auto", best_score: 0.41 }));
    expect(signals.gaps).toEqual([
      { mode: "auto", query: "do you take credit cards?", best_score: 0.41 },
    ]);
  });

  it("keeps the order the searches ran in", () => {
    const signals = newKnowledgeSignals();
    recordGap(signals, gap({ mode: "auto", query: "first" }));
    recordGap(signals, gap({ query: "second" }));
    expect(signals.gaps.map((g) => [g.mode, g.query])).toEqual([
      ["auto", "first"],
      ["tool", "second"],
    ]);
  });

  it("cuts the query at the limit", () => {
    const signals = newKnowledgeSignals();
    recordGap(signals, gap({ query: "q".repeat(KNOWLEDGE_GAP_QUERY_MAX + 300) }));
    expect(signals.gaps[0]?.query).toHaveLength(KNOWLEDGE_GAP_QUERY_MAX);
  });

  it("keeps a query that is exactly at the limit", () => {
    const signals = newKnowledgeSignals();
    const query = "q".repeat(KNOWLEDGE_GAP_QUERY_MAX);
    recordGap(signals, gap({ query }));
    expect(signals.gaps[0]?.query).toBe(query);
  });

  it("ignores every gap past the maximum", () => {
    const signals = newKnowledgeSignals();
    for (let i = 0; i < KNOWLEDGE_GAPS_MAX + 3; i++) recordGap(signals, gap({ query: `q${i}` }));
    expect(signals.gaps).toHaveLength(KNOWLEDGE_GAPS_MAX);
    expect(signals.gaps.map((g) => g.query)).toEqual(["q0", "q1", "q2", "q3", "q4"]);
  });

  it.each([
    ["an empty query", ""],
    ["a query of spaces", "   "],
    ["a query of line breaks and tabs", "\n\t \n"],
    ["a query that is blank up to the limit", `${" ".repeat(KNOWLEDGE_GAP_QUERY_MAX)}late text`],
  ])("ignores %s", (_label, query) => {
    const signals = newKnowledgeSignals();
    recordGap(signals, gap({ query }));
    expect(signals.gaps).toEqual([]);
  });

  it("ignores a query that is not text", () => {
    const signals = newKnowledgeSignals();
    recordGap(signals, gap({ query: 42 as unknown as string }));
    expect(signals.gaps).toEqual([]);
  });

  it("copies the gap: a later change to the caller's object does not reach the list", () => {
    const signals = newKnowledgeSignals();
    const mine = gap();
    recordGap(signals, mine);
    mine.query = "changed";
    expect(signals.gaps[0]?.query).toBe("do you take credit cards?");
  });

  it("does not touch the sensitive mark", () => {
    const signals = newKnowledgeSignals();
    recordGap(signals, gap());
    expect(signals.sensitive).toBe(false);
  });

  describe("a search already in the list", () => {
    it("is not repeated: same mode and same query", () => {
      const signals = newKnowledgeSignals();
      recordGap(signals, gap({ query: "first" }));
      recordGap(signals, gap({ query: "second" }));
      recordGap(signals, gap({ query: "first" }));
      recordGap(signals, gap({ query: "second" }));
      expect(signals.gaps.map((g) => g.query)).toEqual(["first", "second"]);
    });

    it("leaves room for the searches that are new", () => {
      const signals = newKnowledgeSignals();
      for (let i = 0; i < 20; i++) recordGap(signals, gap({ query: "the same question" }));
      for (let i = 0; i < 4; i++) recordGap(signals, gap({ query: `q${i}` }));
      expect(signals.gaps.map((g) => g.query)).toEqual([
        "the same question",
        "q0",
        "q1",
        "q2",
        "q3",
      ]);
    });

    it("keeps the same query of the other mode: the consult and the tool are two searches", () => {
      const signals = newKnowledgeSignals();
      recordGap(signals, gap({ mode: "auto", query: "do you ship abroad?" }));
      recordGap(signals, gap({ mode: "tool", query: "do you ship abroad?" }));
      recordGap(signals, gap({ mode: "auto", query: "do you ship abroad?" }));
      expect(signals.gaps.map((g) => g.mode)).toEqual(["auto", "tool"]);
    });

    it("compares the query as it is kept: cut to the limit", () => {
      const signals = newKnowledgeSignals();
      const head = "q".repeat(KNOWLEDGE_GAP_QUERY_MAX);
      recordGap(signals, gap({ query: `${head} one ending` }));
      recordGap(signals, gap({ query: `${head} another ending` }));
      recordGap(signals, gap({ query: head }));
      expect(signals.gaps).toHaveLength(1);
    });

    it("compares the query exactly: another spelling is another search", () => {
      const signals = newKnowledgeSignals();
      recordGap(signals, gap({ query: "Do you ship abroad?" }));
      recordGap(signals, gap({ query: "do you ship abroad?" }));
      recordGap(signals, gap({ query: "do you ship abroad? " }));
      expect(signals.gaps).toHaveLength(3);
    });

    it("keeps the first one as it was recorded", () => {
      const signals = newKnowledgeSignals();
      recordGap(signals, gap({ best_score: 0.41 }));
      recordGap(signals, gap({ best_score: 0.12 }));
      expect(signals.gaps).toEqual([
        { mode: "tool", query: "do you take credit cards?", best_score: 0.41 },
      ]);
    });
  });
});

describe("isSensitiveChunk", () => {
  it("is true only for the boolean true", () => {
    expect(isSensitiveChunk({ metadata: { sensitive: true } })).toBe(true);
  });

  it.each([
    ["no metadata", {}],
    ["null metadata", { metadata: null }],
    ["empty metadata (a document ingested by hand)", { metadata: {} }],
    ["false", { metadata: { sensitive: false } }],
    ["the text true", { metadata: { sensitive: "true" } }],
    ["the number 1", { metadata: { sensitive: 1 } }],
    ["a mark under another name", { metadata: { is_sensitive: true } }],
  ])("is false for %s", (_label, chunk) => {
    expect(isSensitiveChunk(chunk as { metadata?: Record<string, unknown> | null })).toBe(false);
  });

  it("reads the mark next to the other fields of an indexed item", () => {
    expect(
      isSensitiveChunk({
        metadata: {
          item_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b",
          version_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8c",
          sensitive: true,
          category: null,
        },
      }),
    ).toBe(true);
  });
});

describe("limits and labels", () => {
  it("are the ones of the /complete contract", () => {
    expect(KNOWLEDGE_GAPS_MAX).toBe(5);
    expect(KNOWLEDGE_GAP_QUERY_MAX).toBe(1000);
    expect(SENSITIVE_HANDOFF_REASON).toBe("sensitive_topic");
  });
});
