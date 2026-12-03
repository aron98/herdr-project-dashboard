import { describe, expect, test } from "bun:test";
import type { Board, Card, Column, Lane } from "@herdr-board/core";
import {
  allowedTargets,
  badges,
  boardView,
  collapsedKey,
  NO_PARENT,
  parseFilter,
  parseTargets,
  readCollapsed,
  relation,
  stateName,
  swipeTarget,
  targetState,
  toggled,
} from "./board.ts";
import { card } from "./test-cards.ts";

const COLUMNS: Column[] = [
  { id: "triage", name: "Triage", category: "todo", collapsed: true },
  { id: "todo", name: "To do", category: "todo", collapsed: false },
  { id: "refined", name: "Refined", category: "todo", collapsed: false },
  { id: "done", name: "Done", category: "done", collapsed: false },
];

function lane(parent: string | null, cells: Record<string, Card[]>): Lane {
  return {
    parent,
    title: parent === null ? null : `Story ${parent}`,
    type: parent === null ? null : "story",
    status: parent === null ? null : "todo",
    progress: { done: 1, total: 3, percent: 33 },
    cells: Object.fromEntries(COLUMNS.map((c) => [c.id, cells[c.id] ?? []])),
  };
}

const BOARD: Board = {
  project: "dash",
  columns: COLUMNS,
  lanes: [
    lane("DASH-7", {
      todo: [card({ key: "DASH-8", title: "Rows", labels: ["UI"], depends_on: ["DASH-9"] })],
      refined: [card({ key: "DASH-9", title: "Bars", type: "bug", status: "refined" })],
    }),
    lane(null, { done: [card({ key: "DASH-3", title: "Setup", status: "done", state: "done" })] }),
  ],
};

describe("badges", () => {
  const now = new Date(2026, 11, 3, 9, 0);

  test("shows node, risk, deferral, due date and the warnings (§3.1 Level 2)", () => {
    const list = badges(
      card({
        node: "gpu-box",
        risk: "high",
        not_before: "2026-12-10",
        deferred: true,
        due: "2026-12-01",
        overdue: true,
        node_warning: "node gpu-box unreachable",
        no_criteria: true,
      }),
      now,
    );
    expect(list.map((b) => [b.text, b.tone])).toEqual([
      ["node:gpu-box", "muted"],
      ["high", "blocked"],
      ["⏲ 10 Dec", "dim"],
      ["⏰ 1 Dec", "blocked"],
      ["⚠ node", "blocked"],
      ["⚠", "blocked"],
    ]);
    expect(list[4]?.tip).toBe("node gpu-box unreachable");
  });

  test("a closed card has no dates or warnings", () => {
    const list = badges(
      card({
        state: "done",
        due: "2026-12-01",
        node_warning: "node unreachable",
        no_criteria: true,
      }),
      now,
    );
    expect(list).toEqual([]);
  });
});

describe("boardView", () => {
  test("keeps every lane and the workflow's collapsed columns without a filter", () => {
    const view = boardView(BOARD);
    expect(view.lanes.map((l) => l.id)).toEqual(["DASH-7", NO_PARENT]);
    expect(view.columns.map((c) => c.collapsed)).toEqual([true, false, false, false]);
    expect([view.shown, view.total]).toEqual([3, 3]);
  });

  test("toggles columns and collapses lanes", () => {
    const view = boardView(BOARD, {
      columnToggles: new Set(["triage", "done"]),
      collapsedLanes: new Set([NO_PARENT]),
    });
    expect(view.columns.map((c) => c.collapsed)).toEqual([false, false, false, true]);
    expect(view.lanes.map((l) => l.collapsed)).toEqual([false, true]);
  });

  test("filters by words, labels and types, leaving out lanes without a match", () => {
    const byWord = boardView(BOARD, { filter: parseFilter("setup") });
    expect(byWord.lanes.map((l) => l.id)).toEqual([NO_PARENT]);
    expect([byWord.shown, byWord.total]).toEqual([1, 3]);
    const byLabel = boardView(BOARD, { filter: parseFilter("label:ui") });
    expect(byLabel.lanes[0]?.cells.todo?.map((c) => c.key)).toEqual(["DASH-8"]);
    expect(byLabel.lanes[0]?.cells.refined).toEqual([]);
    const byType = boardView(BOARD, { filter: parseFilter("type:bug") });
    expect(byType.shown).toBe(1);
  });

  test("hovering a card relates its dependencies and dependents", () => {
    const view = boardView(BOARD);
    expect(relation(view, "DASH-8", "DASH-9")).toBe("dependency");
    expect(relation(view, "DASH-9", "DASH-8")).toBe("dependent");
    expect(relation(view, "DASH-8", "DASH-3")).toBeNull();
    expect(relation(view, null, "DASH-9")).toBeNull();
  });
});

describe("collapsed lanes", () => {
  test("are a JSON list per project; anything else reads as none", () => {
    expect(collapsedKey("dash")).toBe("herdr-board.collapsed-lanes:dash");
    expect([...readCollapsed('["DASH-7",3,"(no parent)"]')]).toEqual(["DASH-7", NO_PARENT]);
    expect(readCollapsed("not json").size).toBe(0);
    expect(readCollapsed('{"a":1}').size).toBe(0);
    expect(readCollapsed(null).size).toBe(0);
  });

  test("toggle in and out", () => {
    expect([...toggled(new Set(["a"]), "b")]).toEqual(["a", "b"]);
    expect([...toggled(new Set(["a"]), "a")]).toEqual([]);
  });
});

describe("moves", () => {
  const answer = {
    ticket: "DASH-8",
    status: "todo",
    transitions: [
      { to: "triage", allowed: false, reasons: [{ code: "no_transition", message: "no" }] },
      { to: "refined", allowed: true, transition: { from: "todo", to: "refined" } },
      { to: "done", allowed: false, reasons: [{ code: "no_transition", message: "no" }] },
      { to: "cancelled", allowed: true },
      { allowed: true },
    ],
  };

  test("Move to… offers only the allowed targets, named by their columns", () => {
    const targets = parseTargets(answer);
    expect([...targets.keys()]).toEqual(["triage", "refined", "done", "cancelled"]);
    expect(allowedTargets(targets, COLUMNS)).toEqual([
      { id: "refined", name: "Refined" },
      { id: "cancelled", name: "Cancelled" },
    ]);
    expect(parseTargets(null).size).toBe(0);
  });

  test("columns while dragging: origin, allowed, invalid, or unknown until loaded", () => {
    const targets = parseTargets(answer);
    expect(targetState(targets, "todo", "todo")).toBe("origin");
    expect(targetState(targets, "todo", "refined")).toBe("allowed");
    expect(targetState(targets, "todo", "done")).toBe("invalid");
    expect(targetState(targets, "todo", "elsewhere")).toBe("invalid");
    expect(targetState(null, "todo", "done")).toBe("unknown");
  });

  test("a state off the board is named by its id", () => {
    expect(stateName(COLUMNS, "in_progress")).toBe("In progress");
  });
});

describe("swipeTarget", () => {
  const at = (x: number, y = 0) => ({ x, y });

  test("left goes to the next column, right to the one before", () => {
    expect(swipeTarget(at(200), at(100), 1, 4)).toBe(2);
    expect(swipeTarget(at(100), at(200), 1, 4)).toBe(0);
  });

  test("stays at the ends", () => {
    expect(swipeTarget(at(200), at(100), 3, 4)).toBe(3);
    expect(swipeTarget(at(100), at(200), 0, 4)).toBe(0);
  });

  test("ignores short and mostly vertical swipes", () => {
    expect(swipeTarget(at(200), at(170), 1, 4)).toBe(1);
    expect(swipeTarget(at(200, 0), at(130, 120), 1, 4)).toBe(1);
  });
});
