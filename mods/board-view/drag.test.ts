import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineServer, Store, startServer } from "@herdr-board/engine";
import { type Board, buildRows, type Card, geometry, SIZES } from "./board.js";
import {
  cardPlace,
  columnAt,
  DRAG_THRESHOLD,
  type Drag,
  dropAction,
  dropped,
  homeward,
  loadTargets,
  movePointer,
  parseTargets,
  press,
  rejectionText,
  requestMove,
  springBack,
  targetReason,
  targetState,
} from "./drag.js";
import { BoardApiError, BoardClient } from "./lib/board-client.js";
import { CLIENT_CONFIG_DEFAULTS } from "./lib/contract.js";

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

function sample(): Board {
  return {
    project: "dash",
    columns: COLUMNS,
    lanes: [
      {
        parent: null,
        title: null,
        type: null,
        status: null,
        progress: { done: 0, total: 3, percent: 0 },
        cells: {
          triage: [],
          todo: [card("D-1"), card("D-2")],
          doing: [card("D-3", { status: "doing" })],
          done: [],
        },
      },
    ],
  };
}

const model = buildRows(sample());
// Lane 230, triage 52, then three columns of 190: todo at 282, doing at 472, done at 662.
const geo = geometry(model.columns, 800);
const LIST_HEIGHT = 300;
function column(index: number) {
  const box = geo.columns[index];
  if (box === undefined) throw new Error(`no column ${index}`);
  return box;
}
const [triage, todo, doing] = [column(0), column(1), column(2)];

/** A point in the middle of a column, `row` rows down. */
const at = (box: { x: number; width: number }, row: number) => ({
  x: box.x + box.width / 2,
  y: row * SIZES.row + SIZES.row / 2,
});

function pressed(row = 1): Drag {
  const drag = press(model.rows, geo, at(todo, row), 0);
  if (drag === null) throw new Error("no card pressed");
  return drag;
}

/** Drags D-2 (todo, second row) to the middle of `box`. */
function dragTo(box: { x: number; width: number }, row = 1): Drag {
  return movePointer(pressed(), at(box, row), geo, LIST_HEIGHT).drag;
}

describe("pressing and dragging", () => {
  test("a press on a card starts a drag in its pressed phase, at the card's place", () => {
    const drag = pressed(1);
    expect(drag.card.key).toBe("D-2");
    expect(drag.from).toBe("todo");
    expect(drag.phase).toBe("pressed");
    expect(drag.origin).toEqual({ x: todo.x + SIZES.gap, y: SIZES.row + SIZES.gap });
    expect(drag.size).toEqual({
      width: todo.width - 2 * SIZES.gap,
      height: SIZES.row - 2 * SIZES.gap,
    });
  });

  test("a press on a lane, an empty cell, a count or past the rows isn't a drag", () => {
    expect(press(model.rows, geo, { x: 10, y: 5 }, 0)).toBeNull();
    expect(press(model.rows, geo, at(doing, 1), 0)).toBeNull(); // empty
    expect(press(model.rows, geo, at(triage, 0), 0)).toBeNull(); // collapsed column
    expect(press(model.rows, geo, at(todo, 5), 0)).toBeNull();
    expect(press(model.rows, geo, { x: todo.x + 5, y: -5 }, 0)).toBeNull(); // header
  });

  test("the list's scroll offset is added to find the row, not to the card's place", () => {
    // Scrolled down one row: the second card is drawn on the first row's place.
    const drag = press(model.rows, geo, at(todo, 0), SIZES.row);
    expect(drag?.card.key).toBe("D-2");
    expect(drag?.origin.y).toBe(SIZES.gap);
  });

  test("a small move stays a press (a click); past the threshold it is a drag", () => {
    const drag = pressed();
    const near = movePointer(
      drag,
      { x: drag.press.x + DRAG_THRESHOLD - 1, y: drag.press.y },
      geo,
      LIST_HEIGHT,
    );
    expect(near.drag.phase).toBe("pressed");
    expect(near.started).toBe(false);
    expect(dropAction(near.drag)).toEqual({ kind: "click" });

    const far = movePointer(
      near.drag,
      { x: drag.press.x + DRAG_THRESHOLD, y: drag.press.y },
      geo,
      LIST_HEIGHT,
    );
    expect(far.drag.phase).toBe("dragging");
    expect(far.started).toBe(true);
    // Only the move that crossed the threshold starts it.
    const again = movePointer(far.drag, at(doing, 1), geo, LIST_HEIGHT);
    expect(again.started).toBe(false);
  });

  test("the ghost keeps the pointer's place on the card", () => {
    const drag = pressed();
    const point = { x: drag.press.x + 100, y: drag.press.y + 40 };
    const moved = movePointer(drag, point, geo, LIST_HEIGHT).drag;
    expect(moved.ghost).toEqual({ x: drag.origin.x + 100, y: drag.origin.y + 40 });
  });

  test("the column under the pointer, over the header or the rows; none outside", () => {
    expect(columnAt(geo, at(doing, 3), LIST_HEIGHT)).toBe("doing");
    expect(columnAt(geo, { x: doing.x + 1, y: -SIZES.header + 1 }, LIST_HEIGHT)).toBe("doing");
    expect(columnAt(geo, { x: triage.x + 1, y: 5 }, LIST_HEIGHT)).toBe("triage");
    expect(columnAt(geo, { x: 10, y: 5 }, LIST_HEIGHT)).toBeNull(); // the lanes
    expect(columnAt(geo, { x: geo.width + 1, y: 5 }, LIST_HEIGHT)).toBeNull();
    expect(columnAt(geo, { x: doing.x + 1, y: -SIZES.header - 1 }, LIST_HEIGHT)).toBeNull();
    expect(columnAt(geo, { x: doing.x + 1, y: LIST_HEIGHT }, LIST_HEIGHT)).toBeNull();
  });
});

describe("targets", () => {
  const targets = parseTargets({
    ticket: "D-2",
    status: "todo",
    transitions: [
      { to: "triage", allowed: false, reasons: [{ code: "no_transition", message: "no way" }] },
      { to: "doing", allowed: true, transition: { from: "todo", to: "doing" } },
      {
        to: "done",
        allowed: false,
        reasons: [
          { code: "guard_failed", guard: "deps_done", message: "waiting for D-9" },
          { code: "guard_failed", guard: "deps_done", message: "waiting for D-9" },
        ],
      },
      { bad: true },
    ],
  });

  test("parses the transitions answer by state", () => {
    expect([...targets.keys()]).toEqual(["triage", "doing", "done"]);
    expect(targets.get("doing")).toEqual({ to: "doing", allowed: true });
    expect(parseTargets(null).size).toBe(0);
  });

  test("columns the engine doesn't allow are invalid (dimmed) while dragging", () => {
    const drag = { ...dragTo(doing), targets };
    expect(targetState(drag, "todo")).toBe("origin");
    expect(targetState(drag, "doing")).toBe("allowed");
    expect(targetState(drag, "done")).toBe("invalid");
    expect(targetState(drag, "triage")).toBe("invalid");
    expect(targetReason(drag, "done")).toBe("waiting for D-9");
    expect(targetReason(drag, "doing")).toBeNull();
  });

  test("nothing is dimmed before the targets load, nor outside a drag", () => {
    const drag = dragTo(doing);
    expect(targetState(drag, "done")).toBe("unknown");
    expect(targetState(null, "done")).toBe("none");
    expect(targetState({ ...pressed(), targets }, "done")).toBe("none");
    expect(targetState({ ...dropped(drag), targets }, "done")).toBe("none");
  });
});

describe("dropping", () => {
  test("on another column asks for that move, dimmed or not", () => {
    expect(dropAction(dragTo(doing))).toEqual({ kind: "move", to: "doing" });
    expect(dropAction(dragTo(triage))).toEqual({ kind: "move", to: "triage" });
  });

  test("on its own column or outside the columns cancels", () => {
    const own = movePointer(pressed(), at(todo, 0), geo, LIST_HEIGHT).drag;
    expect(own.phase).toBe("dragging");
    expect(dropAction(own)).toEqual({ kind: "cancel" });
    const outside = movePointer(pressed(), { x: 10, y: 5 }, geo, LIST_HEIGHT).drag;
    expect(dropAction(outside)).toEqual({ kind: "cancel" });
  });

  test("a dropped card waits for the engine; it doesn't follow the pointer any more", () => {
    const drag = dropped(dragTo(doing));
    expect(drag.phase).toBe("moving");
    const moved = movePointer(drag, at(todo, 0), geo, LIST_HEIGHT);
    expect(moved.drag).toBe(drag);
    expect(dropAction(drag)).toEqual({ kind: "cancel" });
  });

  test("springing back sends the ghost to the card's place, one step after", () => {
    const drag = dragTo(doing);
    const back = springBack(dropped(drag));
    expect(back.phase).toBe("returning");
    expect(back.ghost).toEqual(drag.ghost);
    expect(homeward(back).ghost).toEqual(drag.origin);
  });

  test("the list scrolled during the drag: the ghost springs back to where the card is now", () => {
    const drag = dragTo(doing);
    expect(drag.scrollY).toBe(0);
    const back = springBack(dropped(drag));
    // Scrolled down one row: the card is drawn a row higher.
    expect(homeward(back, SIZES.row).ghost).toEqual({
      x: drag.origin.x,
      y: drag.origin.y - SIZES.row,
    });
    expect(cardPlace(drag, SIZES.row).y).toBe(drag.origin.y - SIZES.row);
  });

  test("the toast says why: the engine's reasons, else the error's message", () => {
    const rejected = new BoardApiError(409, "transition_rejected", "D-2 can't move", {
      reasons: [
        { code: "guard_failed", guard: "deps_done", message: "waiting for D-9" },
        { code: "actor_not_allowed", message: "todo → doing is for agent, not human" },
      ],
    });
    expect(rejectionText(rejected)).toBe("waiting for D-9; todo → doing is for agent, not human");
    expect(rejectionText(new BoardApiError(0, "unreachable", "can't reach the engine"))).toBe(
      "can't reach the engine",
    );
  });
});

// ── Against the engine ────────────────────────────────────────────────────────

const FIXTURE = join(import.meta.dir, "../../test/fixtures/read-api");
const TOKEN = "test-token-0123456789";

describe("every move goes through the engine", () => {
  let dir: string;
  let store: Store;
  let server: EngineServer;
  let client: BoardClient;
  const requests: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "board-drag-"));
    await cp(FIXTURE, dir, { recursive: true });
    store = await Store.open({ dataDir: dir, commitInterval: 3_600_000 });
    await store.commit();
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0" });
    requests.length = 0;
    const io = {
      readTextFile: async () => null,
      home: () => dir,
      fetch: (
        url: string,
        init?: { method?: string; headers?: Record<string, string>; body?: string },
      ) => {
        requests.push(`${init?.method} ${new URL(url).pathname}`);
        return fetch(url, init);
      },
      connectWebSocket: () => {
        throw new Error("not in this test");
      },
    };
    client = new BoardClient(io, { defaults: CLIENT_CONFIG_DEFAULTS });
    client.config = { url: String(server.url).replace(/\/+$/, ""), token: TOKEN };
  });

  afterEach(async () => {
    await server.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** The board as the view reads it, and where `key` is on it. */
  async function columnOf(key: string): Promise<string | undefined> {
    const board = (await client.get("/v1/projects/dash/board")) as Board;
    for (const lane of board.lanes) {
      for (const [column, cards] of Object.entries(lane.cells)) {
        if (cards.some((c) => c.key === key)) return column;
      }
    }
    return undefined;
  }

  test("the targets come from the engine's transitions", async () => {
    const targets = await loadTargets(client, "DASH-12");
    expect(requests).toEqual(["GET /v1/tickets/DASH-12/transitions"]);
    expect(targets.get("refined")?.allowed).toBe(true);
    expect(targets.has("todo")).toBe(false); // its own state
    // DASH-5 waits for DASH-6: the engine's guard dims In progress.
    const blocked = await loadTargets(client, "DASH-5");
    expect(blocked.get("in_progress")).toMatchObject({ allowed: false });
  });

  test("an allowed drop is made by the engine, and shows when the board is read again", async () => {
    expect(await columnOf("DASH-12")).toBe("todo");
    const result = await requestMove(client, "DASH-12", "refined");
    expect(result).toEqual({ ok: true });
    expect(requests).toContain("POST /v1/tickets/DASH-12/transition");
    expect(store.ticket("dash", "DASH-12")?.status).toBe("refined");
    expect(await columnOf("DASH-12")).toBe("refined");
  });

  test("a move with a warning in its answer (§8.5) passes it on", async () => {
    const answers = { request: async () => ({ warnings: [{ message: "main stays" }] }) };
    expect(await requestMove(answers, "DASH-12", "done")).toEqual({
      ok: true,
      warning: "main stays",
    });
  });

  test("a rejected drop changes nothing and says why", async () => {
    const before = await columnOf("DASH-5");
    const result = await requestMove(client, "DASH-5", "in_progress");
    expect(result).toEqual({ ok: false, message: expect.stringContaining("waiting for DASH-6") });
    expect(store.ticket("dash", "DASH-5")?.status).toBe("refined");
    expect(await columnOf("DASH-5")).toBe(before);
  });
});
