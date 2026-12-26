import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Board as CoreBoard } from "@herdr-board/core";
import { board as engineBoard, Store } from "@herdr-board/engine";
import { FIXTURE_NOW, generateFixture } from "../../packages/engine/perf/fixture.ts";
import {
  affectsBoard,
  affectsNotices,
  type Board,
  badges,
  boardPath,
  buildRows,
  type Card,
  CardNotices,
  cardGlyph,
  cardNoticesKey,
  collapsedChange,
  collapsedKey,
  collapsedSignature,
  describeCard,
  GLYPHS,
  geometry,
  highlight,
  hitTest,
  inboxPath,
  layout,
  NO_PARENT,
  parseFilter,
  prBadge,
  progressText,
  projectFromProps,
  readCollapsed,
  SIZES,
  shortDate,
  toWritten,
  zoomOf,
} from "./board.js";

const NOW = new Date(2026, 11, 1, 12, 0); // Tue 1 Dec 2026, local time

function card(key: string, overrides: Partial<Card> = {}): Card {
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

const COLUMNS: Board["columns"] = [
  { id: "triage", name: "Triage", category: "todo", collapsed: true },
  { id: "todo", name: "To do", category: "todo", collapsed: false },
  { id: "doing", name: "In progress", category: "active", collapsed: false },
  { id: "done", name: "Done", category: "done", collapsed: false },
];

const progress = (done: number, total: number) => ({
  done,
  total,
  percent: total === 0 ? null : Math.floor((done * 100) / total),
});

/** Story D-1 with four cards, then the "No parent" lane with one. */
function sample(): Board {
  return {
    project: "dash",
    columns: COLUMNS,
    lanes: [
      {
        parent: "D-1",
        title: "Pulse",
        type: "story",
        status: "doing",
        progress: progress(1, 4),
        cells: {
          triage: [card("D-9", { status: "triage" })],
          todo: [
            card("D-3", { labels: ["ui"], depends_on: ["D-2"], waiting_for: ["D-2"] }),
            card("D-4", { type: "bug", title: "Drawer flickers" }),
          ],
          doing: [card("D-2", { status: "doing", state: "working", run: "r1" })],
          done: [card("D-5", { status: "done", state: "done" })],
        },
      },
      {
        parent: null,
        title: null,
        type: null,
        status: null,
        progress: progress(0, 1),
        cells: { triage: [], todo: [card("D-7", { depends_on: ["D-2"] })], doing: [], done: [] },
      },
    ],
  };
}

describe("buildRows", () => {
  test("an open lane has a row per card of its fullest cell, at least two", () => {
    const model = buildRows(sample());
    expect(model.rows.map((r) => r.key)).toEqual([
      "D-1#0",
      "D-1#1",
      `${NO_PARENT}#0`,
      `${NO_PARENT}#1`,
    ]);
    const [first, second] = model.rows;
    // Triage is collapsed by the workflow: its count, on the first row only.
    expect(first?.cells[0]).toEqual({ kind: "count", count: 1 });
    expect(second?.cells[0]).toBeNull();
    // Cells keep the board's (dispatch) order, one card per row.
    expect(first?.cells[1]).toEqual({
      kind: "card",
      card: expect.objectContaining({ key: "D-3" }),
    });
    expect(second?.cells[1]).toEqual({
      kind: "card",
      card: expect.objectContaining({ key: "D-4" }),
    });
    expect(second?.cells[2]).toBeNull();
    expect(model.total).toBe(6);
    expect(model.shown).toBe(6);
  });

  test("a lane with more cards than two takes a row per card", () => {
    const board = sample();
    const lane = board.lanes[0] as Board["lanes"][number];
    lane.cells.todo = ["A-1", "A-2", "A-3", "A-4", "A-5"].map((k) => card(k));
    expect(buildRows(board).rows.filter((r) => r.lane.id === "D-1")).toHaveLength(5);
  });

  test("a collapsed lane is one row of counts per column", () => {
    const model = buildRows(sample(), { collapsedLanes: new Set(["D-1"]) });
    expect(model.rows.map((r) => r.key)).toEqual(["D-1#0", `${NO_PARENT}#0`, `${NO_PARENT}#1`]);
    expect(model.rows[0]?.cells).toEqual([
      { kind: "count", count: 1 },
      { kind: "count", count: 2 },
      { kind: "count", count: 1 },
      { kind: "count", count: 1 },
    ]);
    expect(model.lanes[0]?.collapsed).toBe(true);
  });

  test("toggling a column overrides the workflow's collapsed", () => {
    const model = buildRows(sample(), { columnToggles: new Set(["triage", "done"]) });
    expect(model.columns.map((c) => c.collapsed)).toEqual([false, false, false, true]);
    expect(model.rows[0]?.cells[0]).toEqual({
      kind: "card",
      card: expect.objectContaining({ key: "D-9" }),
    });
    expect(model.rows[0]?.cells[3]).toEqual({ kind: "count", count: 1 });
  });

  test("a filter keeps matching cards and drops lanes without any", () => {
    const model = buildRows(sample(), { filter: parseFilter("drawer") });
    expect(model.lanes.map((l) => l.id)).toEqual(["D-1"]);
    expect(model.shown).toBe(1);
    expect(model.total).toBe(6);
    expect(model.rows[0]?.cells[1]).toEqual({
      kind: "card",
      card: expect.objectContaining({ key: "D-4" }),
    });
  });

  test("dependents are indexed across lanes", () => {
    const model = buildRows(sample());
    expect(model.dependents.get("D-2")).toEqual(["D-3", "D-7"]);
  });
});

describe("filter", () => {
  test("parses words, labels and types", () => {
    expect(parseFilter("  Pulse label:ui TYPE:Bug  drawer ")).toEqual({
      words: ["pulse", "drawer"],
      labels: ["ui"],
      types: ["bug"],
    });
    expect(parseFilter("x", ["story"]).types).toEqual(["story"]);
  });

  const count = (text: string, types: string[] = []) =>
    buildRows(sample(), { filter: parseFilter(text, types) }).shown;

  test("words match the key or title, all of them, any case", () => {
    expect(count("d-7")).toBe(1);
    expect(count("title of")).toBe(5);
    expect(count("title d-3")).toBe(1);
  });

  test("labels must all be present; types are any of", () => {
    expect(count("label:ui")).toBe(1);
    expect(count("label:ui label:api")).toBe(0);
    expect(count("label:UI")).toBe(count("label:ui")); // case doesn't matter, as for type:
    expect(count("type:bug")).toBe(1);
    expect(count("", ["bug", "task"])).toBe(6);
  });
});

describe("geometry and hit test", () => {
  test("open columns share the width, at least the minimum; collapsed ones are narrow", () => {
    const wide = geometry(COLUMNS, 1200);
    const share = Math.floor((1200 - SIZES.lane - SIZES.collapsedColumn) / 3);
    expect(wide.columns.map((b) => b.width)).toEqual([SIZES.collapsedColumn, share, share, share]);
    expect(wide.columns[1]?.x).toBe(SIZES.lane + SIZES.collapsedColumn);
    const narrow = geometry(COLUMNS, 400);
    expect(narrow.columns[1]?.width).toBe(SIZES.column);
    expect(narrow.width).toBe(SIZES.lane + SIZES.collapsedColumn + 3 * SIZES.column);
  });

  test("finds the card, the lane, a count or nothing under the pointer", () => {
    const model = buildRows(sample());
    const geo = geometry(model.columns, 1200);
    const todo = geo.columns[1] as (typeof geo.columns)[number];
    const y = (row: number) => row * SIZES.row + 5;
    expect(hitTest(model.rows, geo, todo.x + 10, y(1))).toMatchObject({
      kind: "card",
      card: { key: "D-4" },
    });
    expect(hitTest(model.rows, geo, 5, y(2))).toMatchObject({
      kind: "lane",
      row: { lane: { id: NO_PARENT } },
    });
    expect(hitTest(model.rows, geo, SIZES.lane + 5, y(0))).toMatchObject({
      kind: "count",
      column: { id: "triage" },
    });
    expect(hitTest(model.rows, geo, todo.x + 10, y(3))).toMatchObject({ kind: "empty" });
    expect(hitTest(model.rows, geo, todo.x + 10, y(4))).toBeNull();
    expect(hitTest(model.rows, geo, geo.width + 1, y(0))).toBeNull();
  });
});

describe("zoom", () => {
  test("the zoom comes from settings, 1 when it is missing or nonsense", () => {
    expect(zoomOf({ zoom: 1.25 })).toBe(1.25);
    expect(zoomOf({ zoom: "2" })).toBe(2);
    expect(zoomOf({})).toBe(1);
    expect(zoomOf(null)).toBe(1);
    expect(zoomOf({ zoom: 0 })).toBe(1);
    expect(zoomOf({ zoom: "x" })).toBe(1);
  });

  test("window px become written px", () => {
    expect(toWritten({ x: 300, y: 150 }, 1)).toEqual({ x: 300, y: 150 });
    expect(toWritten({ x: 300, y: 150 }, 1.25)).toEqual({ x: 240, y: 120 });
    expect(toWritten({ width: 300, height: 150 }, 2)).toEqual({ width: 150, height: 75 });
  });

  // The same area on screen holds the same written px at every zoom: the
  // window px grow with the zoom.
  for (const zoom of [1, 1.25, 2]) {
    test(`at zoom ${zoom} the layout fills the area exactly`, () => {
      const written = { width: 1200, height: 600 };
      const body = { width: written.width * zoom, height: written.height * zoom };
      const fits = layout(COLUMNS, 10, body, zoom);
      expect(fits.height).toBeCloseTo(600);
      expect(fits.listHeight).toBeCloseTo(600 - SIZES.header);
      expect(fits.geo).toEqual(geometry(COLUMNS, 1200));
      expect(fits.geo.width).toBeLessThanOrEqual(1200);
      expect(fits.scrollsSideways).toBe(false);
      expect(fits.scrollsDown).toBe(false); // 10 rows of 30 in 570

      const rowsThatFit = Math.floor((600 - SIZES.header) / SIZES.row);
      expect(layout(COLUMNS, rowsThatFit, body, zoom).scrollsDown).toBe(false);
      expect(layout(COLUMNS, rowsThatFit + 1, body, zoom).scrollsDown).toBe(true);

      const narrow = layout(COLUMNS, 10, { width: 500 * zoom, height: 600 * zoom }, zoom);
      expect(narrow.scrollsSideways).toBe(true);
    });
  }

  test("ignoring the zoom would get it wrong", () => {
    // 1200×600 written px on screen at zoom 1.5 report 1800×900 window px.
    const body = { width: 1800, height: 900 };
    expect(layout(COLUMNS, 25, body, 1.5).scrollsDown).toBe(true); // 750 > 570
    expect(layout(COLUMNS, 25, body, 1).scrollsDown).toBe(false); // what the bug did
  });
});

describe("hovering", () => {
  test("highlights dependencies and dependents", () => {
    const model = buildRows(sample());
    const lit = highlight(model, "D-3");
    expect([...lit.dependencies]).toEqual(["D-2"]);
    expect([...lit.dependents]).toEqual([]);
    expect([...highlight(model, "D-2").dependents]).toEqual(["D-3", "D-7"]);
    expect(highlight(model, null).hovered).toBeNull();
    expect(highlight(model, "NOPE-1").hovered).toBeNull();
  });

  test("the status line names what a card needs and what needs it", () => {
    const model = buildRows(sample());
    expect(describeCard(model, "D-3", NOW)).toBe("D-3  Title of D-3  ·  needs D-2 ⛔");
    expect(describeCard(model, "D-2", NOW)).toBe("D-2  Title of D-2  ·  needed by D-3, D-7");
  });
});

describe("cards", () => {
  test("every card state has a glyph", () => {
    expect(GLYPHS).toEqual({
      ready: "◌",
      working: "●",
      blocked: "⛔",
      review: "◐",
      merging: "⧗",
      deferred: "⏲",
      done: "✓",
      cancelled: "⊘",
    });
  });

  test("a card state this mod doesn't know is a neutral dot (§4.6)", () => {
    expect(cardGlyph("merging")).toEqual({ text: "⧗", colour: "muted" });
    expect(cardGlyph("blocked")).toEqual({ text: "⛔", colour: "blocked" });
    for (const state of ["paused", "constructor"]) {
      expect(cardGlyph(state)).toEqual({ text: "•", colour: "muted" });
    }
  });

  test("badges: node, risk, not before, due and missing criteria", () => {
    const c = card("D-1", {
      node: "gpu-box",
      risk: "high",
      not_before: "2026-12-03",
      due: "2026-11-30",
      deferred: true,
      overdue: true,
      no_criteria: true,
    });
    expect(badges(c, NOW).map((b) => [b.text, b.colour])).toEqual([
      ["node:gpu-box", "muted"],
      ["high", "blocked"],
      ["⏲ 3 Dec", "dim"],
      ["⏰ 30 Nov", "blocked"],
      ["⚠", "blocked"],
    ]);
  });

  test("a node that can't take the ticket warns (§7.3)", () => {
    const c = card("D-1", { node_warning: "node unreachable" });
    expect(badges(c, NOW)).toEqual([
      { text: "⚠ node", colour: "blocked", tip: "node unreachable" },
    ]);
    expect(badges({ ...c, state: "done" }, NOW)).toEqual([]);
  });

  test("a passed not-before and the due date of a closed card aren't shown", () => {
    const c = card("D-1", { not_before: "2026-11-01", due: "2026-12-24", state: "done" });
    expect(badges(c, NOW)).toEqual([]);
    expect(badges({ ...c, state: "ready" }, NOW).map((b) => b.text)).toEqual(["⏰ 24 Dec"]);
  });

  test("not before and due follow the engine's clock and time zone, not this one's", () => {
    // Today, by this machine's date; the engine's host hasn't reached it yet.
    const today = card("D-1", { not_before: "2026-12-01", deferred: true });
    expect(badges(today, NOW).map((b) => [b.text, b.colour])).toEqual([["⏲ 1 Dec", "dim"]]);
    expect(badges({ ...today, deferred: false }, NOW)).toEqual([]);
    // Due today: red only once the engine says it has passed.
    const due = card("D-2", { due: "2026-12-01" });
    expect(badges(due, NOW).map((b) => [b.text, b.colour, b.tip])).toEqual([
      ["⏰ 1 Dec", "muted", "due 1 Dec"],
    ]);
    expect(badges({ ...due, overdue: true }, NOW).map((b) => [b.text, b.colour, b.tip])).toEqual([
      ["⏰ 1 Dec", "blocked", "overdue since 1 Dec"],
    ]);
  });

  test("the pull request badge: number, state, checks, conflict or blocked; a link (§3.1)", () => {
    const url = "https://github.com/example/dash/pull/4";
    const pr = (fields: Partial<NonNullable<Card["pr"]>>) =>
      prBadge(
        card("D-1", {
          pr: { number: 4, url, state: "ready", checks: null, merge: "unknown", ...fields },
        }),
      );
    expect(prBadge(card("D-1"))).toBeNull();
    expect(pr({ state: "draft" })).toEqual({
      text: "#4 draft",
      colour: "muted",
      tip: "pull request #4: draft (click to open)",
      url,
    });
    // A draft, and one waiting for the board or the person, isn't blocked.
    expect(pr({ state: "draft", checks: "passing", merge: "draft" })).toMatchObject({
      text: "#4 draft ✓",
      colour: "muted",
    });
    expect(pr({ checks: "passing", merge: "waiting" })).toMatchObject({
      text: "#4 ready ✓",
      colour: "muted",
      tip: "pull request #4: ready, checks passing (click to open)",
    });
    expect(pr({ checks: "passing", merge: "mergeable" })).toMatchObject({
      text: "#4 ready ✓",
      colour: "muted",
    });
    expect(pr({ checks: "pending", merge: "blocked" })).toMatchObject({
      text: "#4 ready … blocked",
      colour: "blocked",
      tip: "pull request #4: ready, checks pending, blocked (click to open)",
    });
    expect(pr({ checks: "failing" })).toMatchObject({ text: "#4 ready ✕", colour: "blocked" });
    expect(pr({ checks: "passing", merge: "conflict" })).toMatchObject({
      text: "#4 ready ✓ conflict",
      colour: "blocked",
    });
    expect(pr({ state: "merged", checks: "passing", merge: "conflict" })).toMatchObject({
      text: "#4 merged",
      colour: "accent",
    });
    expect(pr({ state: "closed", checks: "failing" })).toMatchObject({
      text: "#4 closed",
      colour: "dim",
    });
  });

  test("short dates", () => {
    expect(shortDate(new Date(2026, 11, 1, 9, 5).toISOString(), NOW)).toBe("09:05");
    expect(shortDate("2026-12-01", NOW)).toBe("1 Dec");
    expect(shortDate("2027-01-02", NOW)).toBe("2 Jan 2027");
    expect(shortDate("soon", NOW)).toBe("soon");
  });

  test("progress text", () => {
    expect(progressText(progress(3, 7))).toBe("3/7");
    expect(progressText(progress(0, 0))).toBe("–");
  });
});

describe("props", () => {
  test("the project comes from props, if it is a name", () => {
    expect(projectFromProps({ project: "dash" })).toBe("dash");
    expect(projectFromProps({ project: "" })).toBeNull();
    expect(projectFromProps({ project: 3 })).toBeNull();
    expect(projectFromProps(null)).toBeNull();
    expect(boardPath("a b")).toBe("/v1/projects/a%20b/board");
  });

  test("collapsed lanes are shared per project, whatever the view's props", () => {
    expect(collapsedKey("dash")).toBe("herdr-board.collapsed-lanes:dash");
    expect(readCollapsed(["D-1", 3, "none"])).toEqual(new Set(["D-1", "none"]));
    expect(readCollapsed(undefined)).toEqual(new Set());
    expect(readCollapsed({ a: 1 })).toEqual(new Set());
  });

  // The app's shared() hands out a new copy on every call: a render that reads
  // an unchanged value mustn't reload the lanes (and rebuild every row).
  test("a render without a change doesn't reload the collapsed lanes", () => {
    const stored = ["none", "D-1"];
    const first = collapsedChange(null, "dash", structuredClone(stored));
    expect(first).not.toBeNull();
    expect(first?.lanes).toEqual(new Set(["D-1", "none"]));
    const source = first?.source ?? null;
    expect(collapsedChange(source, "dash", structuredClone(stored))).toBeNull();
    // The same lanes in another order are the same.
    expect(collapsedChange(source, "dash", ["D-1", "none"])).toBeNull();
    // What toggleLane writes matches what the next render reads back.
    expect(
      collapsedChange(
        { slug: "dash", signature: collapsedSignature(["D-1", "none"]) },
        "dash",
        structuredClone(stored),
      ),
    ).toBeNull();
  });

  test("another view's change or another project reloads the collapsed lanes", () => {
    const source = { slug: "dash", signature: collapsedSignature(["D-1"]) };
    expect(collapsedChange(source, "dash", ["D-1", "D-2"])?.lanes).toEqual(new Set(["D-1", "D-2"]));
    expect(collapsedChange(source, "dash", undefined)?.lanes).toEqual(new Set());
    expect(collapsedChange(source, "other", ["D-1"])?.source).toEqual({
      slug: "other",
      signature: source.signature,
    });
  });
});

// The acceptance criterion: a 300-ticket project scrolls smoothly. Scrolling
// only draws the rows on screen (a virtual list of equal rows); what the
// script does per frame is the visible slice, and the rows are built once per
// board, filter or collapse.
describe("a 300-ticket project", () => {
  let dir: string;
  let store: Store;
  let data: CoreBoard;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "board-view-"));
    await generateFixture(dir, { projects: 1, tickets: 300, git: false });
    store = await Store.open({ dataDir: dir });
    const project = store.projects()[0];
    if (!project) throw new Error("the fixture has no project");
    data = engineBoard(store, project, FIXTURE_NOW);
  });

  afterAll(async () => {
    await store?.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("the engine's board is what the view reads", () => {
    const view: Board = data;
    expect(view.lanes.length).toBeGreaterThan(10);
  });

  test("every card is on exactly one row, in its lane and column", () => {
    const model = buildRows(data);
    const seen = new Map<string, number>();
    for (const row of model.rows) {
      row.cells.forEach((cell, i) => {
        if (cell?.kind !== "card") return;
        seen.set(cell.card.key, (seen.get(cell.card.key) ?? 0) + 1);
        expect(cell.card.status).toBe(model.columns[i]?.id as string);
      });
    }
    const collapsedCards = data.lanes.reduce(
      (n, lane) =>
        n +
        data.columns
          .filter((c) => c.collapsed)
          .reduce((m, c) => m + (lane.cells[c.id]?.length ?? 0), 0),
      0,
    );
    expect(seen.size + collapsedCards).toBe(model.total);
    expect([...seen.values()].every((n) => n === 1)).toBe(true);
  });

  test("rows build in a few milliseconds and hit-testing a pointer move is cheap", () => {
    const started = performance.now();
    for (let i = 0; i < 20; i++) buildRows(data, { filter: parseFilter(i % 2 ? "task" : "") });
    const perBuild = (performance.now() - started) / 20;
    expect(perBuild).toBeLessThan(10);

    const model = buildRows(data);
    // Enough rows that a virtual list matters (what it draws isn't checked
    // here: CI can't run the app).
    expect(model.rows.length).toBeGreaterThan(100);
    const geo = geometry(model.columns, 1400);
    const t0 = performance.now();
    for (let y = 0; y < model.rows.length * SIZES.row; y += 7) hitTest(model.rows, geo, 600, y);
    expect(performance.now() - t0).toBeLessThan(50);
  });
});

describe("card notices", () => {
  const stopped = (ticket: string, reason: string) => ({ kind: "agent_stopped", ticket, reason });
  test("the board follows only its project's inbox", () => {
    expect(inboxPath("a b")).toBe("/v1/inbox?project=a%20b");
  });

  test("the board's resources follow their changes: its project, and every inbox change", () => {
    const ticket = { kind: "ticket", project: "dash", key: "DASH-1" };
    expect(affectsBoard(ticket, "dash")).toBe(true);
    expect(affectsBoard(ticket, "other")).toBe(false);
    expect(affectsBoard({ kind: "inbox" }, "dash")).toBe(false);
    expect(affectsNotices({ kind: "inbox" })).toBe(true);
    expect(affectsNotices(ticket)).toBe(false);
  });

  test("the board reloads when its notices change, not at their first load", () => {
    const notices = new CardNotices();
    const one = { items: [stopped("DASH-1", "node unreachable")] };
    const two = { items: [...one.items, stopped("DASH-2", "node unreachable")] };
    // Before the inbox loads, and at its first load: the board loaded with them.
    expect(notices.changed(undefined)).toBe(false);
    expect(notices.changed(one)).toBe(false);
    // An inbox change that leaves the cards as they are: no reload.
    expect(notices.changed({ items: [...one.items, { kind: "due", ticket: "DASH-3" }] })).toBe(
      false,
    );
    // A new notice on a card: reload, once.
    expect(notices.changed(two)).toBe(true);
    expect(notices.changed(two)).toBe(false);
    expect(notices.changed(one)).toBe(true);
    // Another project: its first load only remembers again.
    notices.forget();
    expect(notices.changed(two)).toBe(false);
    expect(notices.changed(one)).toBe(true);
  });

  test("only agent_stopped items count, in any order; null before the inbox loads", () => {
    const inbox = {
      items: [
        stopped("DASH-2", "node unreachable"),
        { kind: "human_review", ticket: "DASH-3" },
        stopped("DASH-1", "the run failed"),
      ],
    };
    const reordered = { items: [...inbox.items].reverse() };
    expect(cardNoticesKey(inbox)).toBe(cardNoticesKey(reordered));
    // A new review item doesn't change what the cards show.
    expect(cardNoticesKey({ items: [...inbox.items, { kind: "due", ticket: "DASH-4" }] })).toBe(
      cardNoticesKey(inbox),
    );
    expect(
      cardNoticesKey({ items: [...inbox.items, stopped("DASH-5", "node unreachable")] }),
    ).not.toBe(cardNoticesKey(inbox));
    // Nor does an update item, which has no project or ticket (§4.6).
    const update = { kind: "update_failed", project: null, ticket: null, reason: "refused" };
    expect(cardNoticesKey({ items: [...inbox.items, update] })).toBe(cardNoticesKey(inbox));
    expect(cardNoticesKey(undefined)).toBeNull();
    expect(cardNoticesKey({ items: [] })).toBe("");
  });
});
