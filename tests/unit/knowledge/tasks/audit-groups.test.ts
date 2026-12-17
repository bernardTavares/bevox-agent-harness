import { describe, expect, it } from "vitest";

import {
  AUDIT_GROUP_MAX_ITEMS,
  AUDIT_NEIGHBOURS_MAX,
  buildAuditGroups,
  rankNeighbours,
  type AuditNeighbourhood,
} from "../../../../src/knowledge/tasks/audit-groups.js";

/** The id of the n-th invented item: the right shape for a UUID and nothing else. */
const id = (n: number): string => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;

/** An item and its neighbours, each given as [item number, score]. */
function near(n: number, ...neighbours: Array<[number, number]>): AuditNeighbourhood {
  return {
    itemId: id(n),
    neighbours: neighbours.map(([other, score]) => ({ itemId: id(other), score })),
  };
}

/** The groups as lists of item numbers, in order. */
function numbers(groups: Array<{ itemIds: string[] }>): number[][] {
  return groups.map((group) => group.itemIds.map((itemId) => Number(itemId.slice(0, 8))));
}

describe("rankNeighbours", () => {
  it("puts the best first, and takes ties by item id", () => {
    const ranked = rankNeighbours([
      { itemId: id(4), score: 0.6 },
      { itemId: id(3), score: 0.9 },
      { itemId: id(2), score: 0.6 },
    ]);

    expect(ranked).toEqual([
      { itemId: id(3), score: 0.9 },
      { itemId: id(2), score: 0.6 },
      { itemId: id(4), score: 0.6 },
    ]);
  });

  it("keeps the 5 best", () => {
    const ranked = rankNeighbours(
      [1, 2, 3, 4, 5, 6, 7].map((n) => ({ itemId: id(n), score: n / 10 })),
    );

    expect(AUDIT_NEIGHBOURS_MAX).toBe(5);
    expect(ranked.map((neighbour) => neighbour.score)).toEqual([0.7, 0.6, 0.5, 0.4, 0.3]);
  });

  it("an item that comes twice counts once, with its best score", () => {
    // Two spellings of one UUID are one item.
    const lettered = "abcdef01-0000-4000-8000-000000000000";
    const ranked = rankNeighbours([
      { itemId: lettered, score: 0.6 },
      { itemId: id(2), score: 0.7 },
      { itemId: lettered.toUpperCase(), score: 0.8 },
    ]);

    expect(ranked).toEqual([
      { itemId: lettered.toUpperCase(), score: 0.8 },
      { itemId: id(2), score: 0.7 },
    ]);
  });
});

describe("buildAuditGroups", () => {
  it("a group is an anchor and its neighbours, the anchor first and the neighbours best first", () => {
    const { groups, leftOut } = buildAuditGroups(
      [near(1, [3, 0.7], [2, 0.9]), near(2), near(3)],
      200,
    );

    expect(numbers(groups)).toEqual([[1, 2, 3]]);
    expect(leftOut).toBe(0);
  });

  it("an item with no neighbour makes no group", () => {
    const { groups, leftOut } = buildAuditGroups([near(1), near(2), near(3)], 200);

    expect(groups).toEqual([]);
    expect(leftOut).toBe(0);
  });

  it("an item with no neighbour is still in the group of an item it is a neighbour of", () => {
    const { groups } = buildAuditGroups([near(1, [2, 0.8]), near(2)], 200);

    expect(numbers(groups)).toEqual([[1, 2]]);
  });

  it("a pair opens one group, not two", () => {
    const { groups, leftOut } = buildAuditGroups([near(1, [2, 0.8]), near(2, [1, 0.8])], 200);

    expect(numbers(groups)).toEqual([[1, 2]]);
    // The second anchor would have added nothing: it was not cut by a limit.
    expect(leftOut).toBe(0);
  });

  it("takes the anchors in the order of the score of their best neighbour, best first", () => {
    const { groups } = buildAuditGroups(
      [near(1, [2, 0.6]), near(3, [4, 0.9], [5, 0.5]), near(6, [7, 0.7])],
      200,
    );

    expect(numbers(groups)).toEqual([
      [3, 4, 5],
      [6, 7],
      [1, 2],
    ]);
  });

  it("anchors whose best neighbours score the same are taken by item id", () => {
    const { groups } = buildAuditGroups(
      [near(9, [8, 0.8]), near(3, [4, 0.8]), near(5, [6, 0.8])],
      200,
    );

    expect(numbers(groups)).toEqual([
      [3, 4],
      [5, 6],
      [9, 8],
    ]);
  });

  it("every two items of a group count as having been together: none of them opens the same group again", () => {
    const { groups } = buildAuditGroups(
      [
        near(1, [2, 0.9], [3, 0.8]),
        near(2, [1, 0.9], [3, 0.85]),
        // Its two neighbours were with it in the group of the first anchor.
        near(3, [2, 0.85], [1, 0.8]),
      ],
      200,
    );

    expect(numbers(groups)).toEqual([[1, 2, 3]]);
  });

  it("one pair that was not together yet is enough to make a group, with every neighbour of the anchor", () => {
    const { groups } = buildAuditGroups(
      [near(1, [2, 0.9]), near(2, [1, 0.9], [3, 0.7]), near(3, [2, 0.7])],
      200,
    );

    // The second anchor was with the first item already, and not with the third.
    expect(numbers(groups)).toEqual([
      [1, 2],
      [2, 1, 3],
    ]);
  });

  it("a group has 6 items at most: the anchor and its 5 best neighbours", () => {
    const { groups } = buildAuditGroups(
      [near(1, [2, 0.52], [3, 0.9], [4, 0.8], [5, 0.7], [6, 0.6], [7, 0.55], [8, 0.51])],
      200,
    );

    expect(AUDIT_GROUP_MAX_ITEMS).toBe(6);
    expect(numbers(groups)).toEqual([[1, 3, 4, 5, 6, 7]]);
  });

  it("an item is never its own neighbour", () => {
    const { groups } = buildAuditGroups([near(1, [1, 1]), near(2, [2, 1], [3, 0.6])], 200);

    expect(numbers(groups)).toEqual([[2, 3]]);
  });

  it("makes the first groups up to the limit and counts the ones that were cut", () => {
    const items = [
      near(1, [2, 0.9]),
      near(3, [4, 0.8]),
      near(5, [6, 0.7]),
      near(7, [8, 0.6]),
      // A pair of the first group again: it would have made no group anyway.
      near(2, [1, 0.9]),
    ];

    const { groups, leftOut } = buildAuditGroups(items, 2);

    expect(numbers(groups)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(leftOut).toBe(2);
  });

  it("with a limit of no group at all, every group is cut", () => {
    const { groups, leftOut } = buildAuditGroups([near(1, [2, 0.9]), near(3, [4, 0.8])], 0);

    expect(groups).toEqual([]);
    expect(leftOut).toBe(2);
  });

  it("the same input always gives the same groups, in whatever order the items come", () => {
    const items = [
      near(1, [2, 0.8], [3, 0.8]),
      near(2, [1, 0.8], [4, 0.6]),
      near(3, [1, 0.8]),
      near(4, [2, 0.6], [5, 0.55]),
      near(5, [4, 0.55]),
      near(6),
    ];
    const expected = [
      [1, 2, 3],
      [2, 1, 4],
      [4, 2, 5],
    ];

    expect(numbers(buildAuditGroups(items, 200).groups)).toEqual(expected);
    expect(numbers(buildAuditGroups(items, 200).groups)).toEqual(expected);
    expect(numbers(buildAuditGroups([...items].reverse(), 200).groups)).toEqual(expected);
    const shuffled = [items[3]!, items[0]!, items[5]!, items[2]!, items[4]!, items[1]!];
    expect(numbers(buildAuditGroups(shuffled, 200).groups)).toEqual(expected);
  });

  it("does not change what it was given", () => {
    const items = [near(1, [3, 0.6], [2, 0.9]), near(2, [1, 0.9])];
    const before = JSON.stringify(items);

    buildAuditGroups(items, 200);

    expect(JSON.stringify(items)).toBe(before);
  });
});
