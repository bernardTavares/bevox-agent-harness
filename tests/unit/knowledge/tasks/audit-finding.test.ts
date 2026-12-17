import { describe, expect, it } from "vitest";

import { aiAuditFindingSchema } from "../../../../src/knowledge/messages.js";
import {
  AUDIT_FINDING_RESPONSE_SCHEMA,
  findingOf,
  writtenFindingSchema,
  type AuditFindingItem,
} from "../../../../src/knowledge/tasks/audit-finding.js";

import { itemId, versionId } from "./audit-helpers.js";

// Invented content: no organization, customer or person is real.

/** An item a finding can be about: its id, its version, and the two marks the rules read. */
function shown(n: number, over: Partial<AuditFindingItem> = {}): AuditFindingItem {
  return { itemId: itemId(n), versionId: versionId(n), inReview: false, sensitive: false, ...over };
}

/** A finding as the model writes it, read as the tasks read it. */
function written(over: Record<string, unknown> = {}) {
  return writtenFindingSchema.parse({
    type: "overlap",
    severity: "low",
    item_ids: [itemId(1), itemId(2)],
    explanation: "The two items answer the same question.",
    fix: null,
    ...over,
  });
}

const MERGE = {
  kind: "merge",
  keep_item_id: itemId(1),
  archive_item_ids: [itemId(2)],
  question: "When is the bakery open?",
  answer: "Every day, from seven to seven.",
};

describe("findingOf: the rules the report and the conversation share", () => {
  it("keeps a finding about items that were shown, each at the version that was read", () => {
    const finding = findingOf(written({ fix: MERGE }), [shown(1), shown(2), shown(3)]);

    expect(finding).toEqual({
      type: "overlap",
      severity: "low",
      items: [
        { item_id: itemId(1), version_id: versionId(1) },
        { item_id: itemId(2), version_id: versionId(2) },
      ],
      explanation: "The two items answer the same question.",
      fix: MERGE,
    });
    expect(aiAuditFindingSchema.safeParse(finding).success).toBe(true);
  });

  it("drops an id that was not shown, and a finding left with fewer than 2 items", () => {
    const about = written({ item_ids: [itemId(1), itemId(9), ` ${itemId(2).toUpperCase()} `] });

    expect(findingOf(about, [shown(1), shown(2)])?.items).toEqual([
      { item_id: itemId(1), version_id: versionId(1) },
      { item_id: itemId(2), version_id: versionId(2) },
    ]);
    // The second item was not shown: one item is not a finding.
    expect(findingOf(about, [shown(1)])).toBeNull();
    expect(findingOf(written(), [])).toBeNull();
  });

  it("drops a finding with no explanation", () => {
    expect(findingOf(written({ explanation: "  \n " }), [shown(1), shown(2)])).toBeNull();
  });

  it("a fix that is not sound loses, and its finding stays", () => {
    const items = [shown(1), shown(2)];

    // A sensitive item is never merged with one that is not.
    expect(findingOf(written({ fix: MERGE }), [shown(1, { sensitive: true }), shown(2)])).toEqual({
      ...findingOf(written(), items),
      fix: null,
    });
    // An item in review is not the one that stays, and is not rewritten.
    expect(
      findingOf(written({ fix: MERGE }), [shown(1, { inReview: true }), shown(2)])?.fix,
    ).toBeNull();
    // An id of the fix is of no item of the finding.
    expect(
      findingOf(written({ fix: { ...MERGE, archive_item_ids: [itemId(3)] } }), [...items, shown(3)])
        ?.fix,
    ).toBeNull();
    // Not a fix at all.
    expect(findingOf(written({ fix: "merge them" }), items)?.fix).toBeNull();
  });

  it("a finding with no fix key has no fix", () => {
    const { fix: _none, ...bare } = written();

    expect(findingOf(bare, [shown(1), shown(2)])?.fix).toBeNull();
  });

  it("reads only the shape of a finding: a type, a severity, the ids and an explanation", () => {
    for (const wrong of [
      { type: "typo" },
      { severity: "urgent" },
      { item_ids: itemId(1) },
      { explanation: undefined },
    ]) {
      expect(writtenFindingSchema.safeParse({ ...written(), ...wrong }).success).toBe(false);
    }
    // The limits and the fix are decided on the finding, not on its shape.
    expect(writtenFindingSchema.safeParse(written({ item_ids: [], fix: 7 })).success).toBe(true);
  });

  it("the finding is asked for in the format of the contract, with a fix that is not required", () => {
    expect(AUDIT_FINDING_RESPONSE_SCHEMA).toMatchObject({
      type: "object",
      required: ["type", "severity", "item_ids", "explanation"],
      additionalProperties: false,
      properties: {
        type: { type: "string", enum: ["contradiction", "overlap", "ambiguity"] },
        severity: { type: "string", enum: ["high", "medium", "low"] },
        item_ids: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6 },
        explanation: { type: "string", minLength: 1, maxLength: 500 },
        fix: {
          type: "object",
          required: ["kind", "question", "answer"],
          additionalProperties: false,
        },
      },
    });
  });
});
