/**
 * The board view, loaded into the fake app (`mods/fake-app.ts`) with a board
 * that has every kind of row and card, for the tests that draw it.
 */
import { FakeCx as Cx, type FakeCx } from "../fake-app.js";
import type { Board, Card } from "./board.js";

type Pr = NonNullable<Card["pr"]>;

export function prOf(number: number, fields: Partial<Pr> = {}): Pr {
  const url = `https://github.com/example/dash/pull/${number}`;
  return { number, url, state: "ready", checks: "passing", merge: "mergeable", ...fields };
}

export function card(key: string, overrides: Partial<Card> = {}): Card {
  return {
    key,
    title: `Title of ${key}`,
    type: "task",
    status: "todo",
    state: "ready",
    dimmed: false,
    priority: null,
    labels: [],
    node: null,
    risk: null,
    not_before: null,
    due: null,
    deferred: false,
    overdue: false,
    depends_on: [],
    waiting_for: [],
    no_criteria: false,
    run: null,
    node_warning: null,
    pr: null,
    issue: null,
    ...overrides,
  };
}

/** The cards of "To do" of the lane D-1, one per row, in order. */
const TODO: Card[] = [
  card("D-2", { pr: prOf(2) }),
  card("D-3", { pr: prOf(3, { state: "draft", checks: "pending", merge: "draft" }) }),
  card("D-4"),
  card("D-5", { pr: prOf(5, { checks: "failing", merge: "conflict" }), dimmed: true }),
  card("D-6", {
    node: "gpu-box",
    node_warning: "unreachable",
    risk: "high",
    not_before: "2099-01-01",
    deferred: true,
    due: "2026-01-01",
    overdue: true,
    no_criteria: true,
    depends_on: ["D-2"],
    waiting_for: ["D-2"],
    pr: prOf(6, { merge: "blocked" }),
  }),
];

export function board(): Board {
  return {
    project: "dash",
    columns: [
      { id: "triage", name: "Triage", category: "todo", collapsed: true },
      { id: "todo", name: "To do", category: "todo", collapsed: false },
      { id: "doing", name: "In progress", category: "active", collapsed: false },
      { id: "done", name: "Done", category: "done", collapsed: false },
    ],
    lanes: [
      {
        parent: "D-1",
        title: "Pulse",
        type: "story",
        status: "doing",
        progress: { done: 1, total: 7, percent: 14 },
        cells: {
          triage: [card("D-9", { status: "triage" })],
          todo: [...TODO],
          doing: [card("D-7", { status: "doing", state: "working", run: "r1", pr: prOf(7) })],
          done: [
            card("D-8", {
              status: "done",
              state: "done",
              pr: prOf(8, { state: "merged", checks: null }),
            }),
          ],
        },
      },
      {
        parent: null,
        title: null,
        type: null,
        status: null,
        progress: { done: 0, total: 1, percent: 0 },
        cells: { triage: [], todo: [], doing: [], done: [card("D-10", { pr: prOf(10) })] },
      },
    ],
  };
}

/** The view's own fields the tests set or read, and its two entry points. */
export interface BoardViewUnderTest {
  init(props: unknown, cx: FakeCx): void;
  render(cx: FakeCx): unknown;
  board: { data: Board | undefined };
  body: { width: number; height: number };
  collapsedLanes: Set<string>;
  hovered: string | null;
  hoveredLink: "pr" | "issue" | null;
  drag: import("./drag.js").Drag | null;
}

/** A board view showing {@link board}. Needs `installFakeApp()` first. */
export async function boardView(): Promise<BoardViewUnderTest> {
  // `main.js` is plain JavaScript outside `tsconfig.json`: loaded by a path `tsc` doesn't follow.
  const path = `${import.meta.dir}/main.js`;
  const { default: BoardView } = await import(path);
  const view: BoardViewUnderTest = new BoardView();
  view.init({}, new Cx());
  (view as unknown as { slug: string }).slug = "dash";
  view.board.data = board();
  view.body = { width: 1200, height: 600 };
  return view;
}

/** The board in every state that changes what its rows draw. */
export async function boardDrawings(): Promise<Map<string, BoardViewUnderTest>> {
  const { geometry, buildRows } = await import("./board.js");
  const { movePointer, press } = await import("./drag.js");
  const hovered = await boardView();
  hovered.hovered = "D-2";
  hovered.hoveredLink = "pr";
  const collapsed = await boardView();
  collapsed.collapsedLanes.add("D-1");
  const dragged = await boardView();
  const model = buildRows(board());
  const geo = geometry(model.columns, 1200);
  const at = { x: (geo.columns[1]?.x ?? 0) + 10, y: 15 };
  const pressed = press(model.rows, geo, at, 0);
  if (pressed === null) throw new Error("no card to drag");
  dragged.drag = movePointer(pressed, { x: at.x + 300, y: at.y }, geo, 500).drag;
  // An engine newer than the mod sends a state it doesn't know (§4.6).
  const unknown = await boardView();
  const paused = { state: "paused" as Card["state"] };
  for (const lane of unknown.board.data?.lanes ?? []) {
    for (const cards of Object.values(lane.cells)) {
      cards.splice(0, cards.length, ...cards.map((c) => ({ ...c, ...paused })));
    }
  }
  unknown.drag = { ...dragged.drag, card: { ...dragged.drag.card, ...paused } };
  return new Map([
    ["at rest", await boardView()],
    ["a card and its badge hovered", hovered],
    ["a lane collapsed", collapsed],
    ["a card dragged", dragged],
    ["cards in a state the mod doesn't know, one dragged", unknown],
  ]);
}
