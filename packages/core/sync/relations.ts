/**
 * Relationships taken from GitHub at the first import (§14.3, §14.6):
 * sub-issues become `parent`, "blocked by" becomes `depends_on`, and untyped
 * parents get the lowest type that can hold their sub-issues. A relationship
 * the board can't hold is left alone on GitHub and listed.
 */
import { isValidParentType, type TicketType } from "../model/index.ts";

/** An issue at the import, by its number. */
export interface RelationNode {
  number: number;
  /** Its type as taken; `null` for an untyped issue (§14.3). */
  type: TicketType | null;
  /** Its parent issue's number, within the linked repository. */
  parent: number | null;
  /** The issues blocking it, within the linked repository. */
  blockedBy: readonly number[];
}

/** A relationship left alone on GitHub (§14.3), and why. */
export interface LeftRelation {
  relation: "parent" | "blocked_by";
  /** The issue that has it. */
  issue: number;
  /** The other issue: the parent, or the blocker. */
  other: number;
  reason: string;
}

export interface ResolvedRelations {
  /** Each issue's type: the taken one, or the one worked out (`task` for an untyped leaf). */
  types: Map<number, TicketType>;
  /** The types worked out from sub-issues, for untyped parents. */
  workedOut: Set<number>;
  parent: Map<number, number>;
  dependsOn: Map<number, number[]>;
  left: LeftRelation[];
}

/**
 * Works out types and the relationships the board holds (§14.3): from the
 * bottom up, an untyped issue with sub-issues is a `story` when they are all
 * tasks or bugs and an `epic` when one is a story; a sub-issue its parent's
 * type can't hold (an `Epic` under anything, a `Story` under a `Story`, any
 * under a `Task` or `Bug`) is left alone, which also ends an untyped chain
 * after three levels. Blockers are taken in number order; one that would
 * make a cycle is left alone.
 */
export function resolveRelations(nodes: readonly RelationNode[]): ResolvedRelations {
  const byNumber = new Map(nodes.map((n) => [n.number, n]));
  const children = new Map<number, number[]>();
  for (const node of nodes) {
    if (node.parent === null || !byNumber.has(node.parent) || node.parent === node.number) continue;
    const list = children.get(node.parent) ?? [];
    list.push(node.number);
    children.set(node.parent, list);
  }
  const types = new Map<number, TicketType>();
  const workedOut = new Set<number>();
  const parent = new Map<number, number>();
  const left: LeftRelation[] = [];
  const visiting = new Set<number>();

  const resolve = (number: number): TicketType => {
    const known = types.get(number);
    if (known) return known;
    const node = byNumber.get(number) as RelationNode;
    // GitHub keeps sub-issues a tree; a loop here would be a bad answer.
    if (visiting.has(number)) return node.type ?? "task";
    visiting.add(number);
    const kids = (children.get(number) ?? []).sort((a, b) => a - b);
    const kidTypes = kids.map((k) => [k, resolve(k)] as const);
    let type: TicketType;
    if (node.type !== null) {
      type = node.type;
    } else {
      const holdable = kidTypes.filter(([, t]) => t !== "epic");
      type = holdable.some(([, t]) => t === "story")
        ? "epic"
        : holdable.length > 0
          ? "story"
          : "task";
      if (holdable.length > 0) workedOut.add(number);
    }
    for (const [kid, kidType] of kidTypes) {
      if (isValidParentType(kidType, type)) parent.set(kid, number);
      else {
        left.push({
          relation: "parent",
          issue: kid,
          other: number,
          reason: `${article(kidType)} can't be a sub-issue of ${article(type)}`,
        });
      }
    }
    visiting.delete(number);
    types.set(number, type);
    return type;
  };
  for (const node of [...nodes].sort((a, b) => a.number - b.number)) resolve(node.number);

  const dependsOn = new Map<number, number[]>();
  const reaches = (from: number, to: number): boolean => {
    const seen = new Set<number>();
    const stack = [from];
    while (stack.length > 0) {
      const at = stack.pop() as number;
      if (at === to) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      stack.push(...(dependsOn.get(at) ?? []));
    }
    return false;
  };
  for (const node of [...nodes].sort((a, b) => a.number - b.number)) {
    for (const blocker of [...new Set(node.blockedBy)].sort((a, b) => a - b)) {
      if (!byNumber.has(blocker)) continue;
      if (blocker === node.number || reaches(blocker, node.number)) {
        left.push({
          relation: "blocked_by",
          issue: node.number,
          other: blocker,
          reason: "it would make a cycle of blockers",
        });
        continue;
      }
      const list = dependsOn.get(node.number) ?? [];
      list.push(blocker);
      dependsOn.set(node.number, list);
    }
  }
  return { types, workedOut, parent, dependsOn, left };
}

function article(type: TicketType): string {
  return `${type === "epic" ? "an" : "a"} ${type}`;
}
