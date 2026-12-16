/**
 * The groups of an audit report (contract 1.6.0): which items the model is
 * shown together.
 *
 * A report compares only items that are alike. Each audited item comes here
 * with its neighbours, the other audited items most like it, and the groups
 * are made from them:
 *  - a group is one item, the anchor, and its neighbours: 2 to 6 items, the
 *    anchor first and the neighbours best first;
 *  - the anchors are taken in the order of the score of their best
 *    neighbour, best first; two that score the same, by item id;
 *  - a group is made only when at least one pair of the anchor and a
 *    neighbour has not been together in a group yet. Every two items of a
 *    group that was made count as having been together, so two items that
 *    are each other's only neighbour are shown once, not twice;
 *  - an item with no neighbour makes no group. It can still be in the group
 *    of an item it is a neighbour of;
 *  - a report has a limit of groups: the first ones in that order are made,
 *    and the others are counted.
 *
 * Pure functions: the same input gives the same groups, in whatever order
 * the items come. Two ids that differ only in the case of their letters are
 * the same item. Nothing here reads a text, calls a model or logs.
 */

/** Neighbours an item keeps, at most. */
export const AUDIT_NEIGHBOURS_MAX = 5;

/** Items of a group, at most: the anchor and its neighbours. */
export const AUDIT_GROUP_MAX_ITEMS = AUDIT_NEIGHBOURS_MAX + 1;

/** Another audited item, and how like the item it is: the score of the search, from 0 to 1. */
export interface AuditNeighbour {
  itemId: string;
  score: number;
}

/** One audited item and its neighbours. */
export interface AuditNeighbourhood {
  itemId: string;
  neighbours: readonly AuditNeighbour[];
}

/** The items the model is shown together: the anchor, then its neighbours, best first. */
export interface AuditGroup {
  itemIds: string[];
}

export interface AuditGrouping {
  /** The groups of the report, in the order they are made. */
  groups: AuditGroup[];
  /** How many more would have been made without the limit of groups. */
  leftOut: number;
}

/** An id as two of them are compared. */
function keyOf(itemId: string): string {
  return itemId.toLowerCase();
}

/** The order of two ids, by their characters: the same on every machine. */
function byId(a: string, b: string): number {
  const one = keyOf(a);
  const other = keyOf(b);
  if (one === other) return 0;
  return one < other ? -1 : 1;
}

/**
 * The neighbours an item keeps: each item once, with its best score; the
 * best first, two that score the same by item id; `AUDIT_NEIGHBOURS_MAX` at
 * most.
 */
export function rankNeighbours(neighbours: Iterable<AuditNeighbour>): AuditNeighbour[] {
  const best = new Map<string, AuditNeighbour>();
  for (const neighbour of neighbours) {
    const known = best.get(keyOf(neighbour.itemId));
    if (known === undefined || neighbour.score > known.score) {
      best.set(keyOf(neighbour.itemId), { itemId: neighbour.itemId, score: neighbour.score });
    }
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score || byId(a.itemId, b.itemId))
    .slice(0, AUDIT_NEIGHBOURS_MAX);
}

/** What says that two items were in a group together, whichever comes first. */
function pairOf(a: string, b: string): string {
  const one = keyOf(a);
  const other = keyOf(b);
  return one < other ? `${one}|${other}` : `${other}|${one}`;
}

/**
 * The groups of a report, `maxGroups` at most, and how many the limit cut.
 * A group the limit cut still counts its items as having been together: what
 * is counted is what would have been made, one by one, in the same order.
 */
export function buildAuditGroups(
  items: readonly AuditNeighbourhood[],
  maxGroups: number,
): AuditGrouping {
  const anchors = items
    .map((item) => ({
      itemId: item.itemId,
      // An item is never its own neighbour.
      neighbours: rankNeighbours(
        item.neighbours.filter((neighbour) => keyOf(neighbour.itemId) !== keyOf(item.itemId)),
      ),
    }))
    .filter((item) => item.neighbours.length > 0)
    .sort(
      (a, b) =>
        (b.neighbours[0]?.score ?? 0) - (a.neighbours[0]?.score ?? 0) || byId(a.itemId, b.itemId),
    );

  const together = new Set<string>();
  const groups: AuditGroup[] = [];
  let leftOut = 0;
  for (const anchor of anchors) {
    const fresh = anchor.neighbours.some(
      (neighbour) => !together.has(pairOf(anchor.itemId, neighbour.itemId)),
    );
    if (!fresh) continue;

    const itemIds = [anchor.itemId, ...anchor.neighbours.map((neighbour) => neighbour.itemId)];
    itemIds.forEach((one, index) => {
      for (const other of itemIds.slice(index + 1)) together.add(pairOf(one, other));
    });
    if (groups.length < maxGroups) groups.push({ itemIds });
    else leftOut += 1;
  }
  return { groups, leftOut };
}
