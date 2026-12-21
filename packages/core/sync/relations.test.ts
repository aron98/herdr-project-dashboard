import { describe, expect, test } from "bun:test";
import { type RelationNode, resolveRelations } from "./relations.ts";

function node(number: number, type: RelationNode["type"], parent: number | null = null) {
  return { number, type, parent, blockedBy: [] as number[] };
}

describe("relationships at the first import (§14.3)", () => {
  test("an untyped parent of tasks is a story, of a story an epic", () => {
    const r = resolveRelations([
      node(1, null),
      node(2, null, 1),
      node(3, "task", 2),
      node(4, "bug", 2),
    ]);
    expect(r.types.get(2)).toBe("story");
    expect(r.types.get(1)).toBe("epic");
    expect([...r.workedOut].sort()).toEqual([1, 2]);
    expect(r.parent.get(2)).toBe(1);
    expect(r.parent.get(3)).toBe(2);
    expect(r.left).toEqual([]);
  });

  test("an untyped leaf is a task", () => {
    const r = resolveRelations([node(1, null)]);
    expect(r.types.get(1)).toBe("task");
    expect(r.workedOut.size).toBe(0);
  });

  test("an untyped chain deeper than three levels leaves the link above the third", () => {
    const r = resolveRelations([
      node(1, null),
      node(2, null, 1),
      node(3, null, 2),
      node(4, null, 3),
    ]);
    expect(r.types.get(4)).toBe("task");
    expect(r.types.get(3)).toBe("story");
    expect(r.types.get(2)).toBe("epic");
    expect(r.types.get(1)).toBe("task");
    expect(r.parent.has(2)).toBe(false);
    expect(r.left).toEqual([
      { relation: "parent", issue: 2, other: 1, reason: "an epic can't be a sub-issue of a task" },
    ]);
  });

  test("a sub-issue its typed parent can't hold is left alone", () => {
    const r = resolveRelations([
      node(1, "task"),
      node(2, "bug", 1),
      node(3, "story"),
      node(4, null, 3),
      node(5, null, 4),
    ]);
    expect(r.parent.has(2)).toBe(false);
    // 5 is a task, so 4 is worked out as a story: a story under a Story isn't held.
    expect(r.types.get(4)).toBe("story");
    expect(r.parent.get(5)).toBe(4);
    expect(r.parent.has(4)).toBe(false);
    expect(r.left.map((l) => [l.issue, l.other])).toEqual([
      [2, 1],
      [4, 3],
    ]);
  });

  test("blockers that would make a cycle are left alone", () => {
    const r = resolveRelations([
      { number: 1, type: "task", parent: null, blockedBy: [2] },
      { number: 2, type: "task", parent: null, blockedBy: [3] },
      { number: 3, type: "task", parent: null, blockedBy: [1, 9] },
    ]);
    expect(r.dependsOn.get(1)).toEqual([2]);
    expect(r.dependsOn.get(2)).toEqual([3]);
    expect(r.dependsOn.get(3)).toBeUndefined();
    expect(r.left).toEqual([
      { relation: "blocked_by", issue: 3, other: 1, reason: "it would make a cycle of blockers" },
    ]);
  });
});
