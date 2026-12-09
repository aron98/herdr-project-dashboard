import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WORKFLOW, readyTickets } from "@herdr-board/core";
import { type EngineServer, Store, startServer } from "@herdr-board/engine";
import type { Board } from "../board-view/board.js";
import { BoardApiError, BoardClient } from "./lib/board-client.js";
import { CLIENT_CONFIG_DEFAULTS } from "./lib/contract.js";
import {
  addState,
  addTransition,
  canSave,
  deleteState,
  type EditResult,
  editorGraph,
  isIdLocked,
  moveState,
  renameState,
  saveBody,
  toWorkflowFile,
  type WorkflowEditor,
  type WorkflowGraph,
} from "./lib/workflow-editor.js";
import {
  arrowShapes,
  CANVAS_MARGIN,
  canvasSize,
  closeAction,
  customiseBody,
  effectChoices,
  effectLabel,
  finishRenaming,
  hitTest,
  isDirty,
  keepSelection,
  loadEditor,
  movedText,
  moveTargets,
  moveTo,
  needsTicketReload,
  newBoxPosition,
  ownTab,
  placeTickets,
  pressAt,
  profilesOf,
  projectFromProps,
  refreshEditor,
  releaseAt,
  saveBlocker,
  saveProblems,
  scheduleReferences,
  schedulesPath,
  segmentDistance,
  signature,
  ticketCounts,
  ticketsPath,
  toggle,
  toggleEffect,
  transitionTitle,
  unplacedTickets,
  WORKFLOW_MOD,
  type WorkflowView,
  workflowPath,
} from "./workflow.js";

const PROFILES = ["implementer", "reviewer"];

function view(overrides: Partial<WorkflowView> = {}): WorkflowView {
  return {
    project: "dash",
    workflow: structuredClone(DEFAULT_WORKFLOW) as WorkflowView["workflow"],
    customised: true,
    global: false,
    profiles: PROFILES,
    ...overrides,
  };
}

function ok(result: EditResult): WorkflowEditor {
  if (!result.ok) throw new Error(`edit refused: ${result.error.message}`);
  return result.editor;
}

/** Two boxes side by side and the arrows between them. */
function twoBoxes(arrows: { from: string; to: string }[]): WorkflowGraph {
  const box = (id: string, x: number) => ({
    id,
    name: id,
    category: "todo" as const,
    order: 1,
    hidden_on_board: false,
    collapsed: false,
    x,
    y: 100,
    width: 180,
    height: 72,
    problems: [],
  });
  return {
    boxes: [box("a", 40), box("b", 400)],
    arrows: arrows.map((a, index) => ({
      index,
      ...a,
      actors: "H",
      guards: 0,
      label: "H",
      problems: [],
    })),
    problems: [],
  };
}

describe("props and loading", () => {
  test("the project comes from props", () => {
    expect(projectFromProps({ project: " dash " })).toBe("dash");
    expect(projectFromProps({ project: "" })).toBeNull();
    expect(projectFromProps(undefined)).toBeNull();
    expect(WORKFLOW_MOD).toBe("board-workflow");
  });

  test("paths", () => {
    expect(workflowPath("dash")).toBe("/v1/projects/dash/workflow");
    expect(ticketsPath("a b")).toBe("/v1/projects/a%20b/tickets");
    expect(schedulesPath("dash")).toBe("/v1/projects/dash/schedules");
  });

  test("tickets are counted per state; schedules refer to their spawn_into", () => {
    expect(
      ticketCounts({ tickets: [{ status: "todo" }, { status: "todo" }, { status: "done" }] }),
    ).toEqual({ todo: 2, done: 1 });
    expect(ticketCounts(undefined)).toEqual({});
    expect(
      scheduleReferences({
        schedules: [
          { id: "nightly", spawn_into: "refined" },
          { id: "weekly", spawn_into: "refined" },
          { id: "odd" },
        ],
      }),
    ).toEqual({ refined: ["schedule nightly", "schedule weekly"] });
  });

  test("profiles: the engine's list, else those the effects name", () => {
    expect(profilesOf(view({ profiles: ["a"] }))).toEqual(["a"]);
    const { profiles: _, ...old } = view();
    expect(profilesOf(old)).toEqual(["implementer", "reviewer"]);
  });

  test("a loaded editor has no unsaved changes; an edit makes some, undoing it none", () => {
    const editor = loadEditor(view(), { refined: 2 }, { refined: ["schedule nightly"] });
    const baseline = signature(editor);
    expect(isDirty(editor, baseline)).toBe(false);
    expect(isIdLocked(editor, "refined")).toBe(true);
    const moved = ok(moveState(editor, "todo", { x: 500, y: 500 }));
    expect(isDirty(moved, baseline)).toBe(true);
    const renamed = ok(renameState(editor, "todo", "To do"));
    expect(isDirty(renamed, baseline)).toBe(false);
  });

  test("Save is blocked read-only, while saving, with problems or without changes", () => {
    const editor = loadEditor(view(), {}, {});
    const baseline = signature(editor);
    const base = { editor, baseline, customised: true, saving: false };
    expect(saveBlocker({ ...base, customised: false })).toContain("read-only");
    expect(saveBlocker({ ...base, saving: true })).toBe("Saving…");
    expect(saveBlocker(base)).toBe("No changes");
    const broken = ok(addState(editor, { name: "Orphan" }));
    expect(saveBlocker({ ...base, editor: broken })).toBe("Fix the problems first");
    const moved = ok(moveState(editor, "todo", { x: 0, y: 0 }));
    expect(saveBlocker({ ...base, editor: moved })).toBeNull();
  });

  test("new loads during editing keep the edits and take the new ticket counts", () => {
    const loaded = view();
    const editor = loadEditor(loaded, {}, {});
    // `refined` had no tickets at load, so it is deleted without asking.
    const edited = ok(deleteState(editor, "refined"));
    const fresh = refreshEditor(edited, view(), { refined: 2, todo: 1 }, {}, loaded.workflow);
    expect(fresh.changedElsewhere).toBe(false);
    expect(fresh.editor.workflow.states.some((s) => s.id === "refined")).toBe(false);
    expect(fresh.editor.tickets).toEqual({ refined: 2, todo: 1 });
    // The tickets that got there meanwhile need a place before Save.
    expect(unplacedTickets(fresh.editor)).toEqual([{ id: "refined", tickets: 2 }]);
    const base = {
      editor: fresh.editor,
      baseline: signature(editor),
      customised: true,
      saving: false,
    };
    expect(saveBlocker(base)).toBe(
      "2 tickets are in refined, which the edits take away: choose where they go",
    );
    const placed = placeTickets(fresh.editor, "refined", "todo");
    expect(unplacedTickets(placed)).toEqual([]);
    expect(saveBlocker({ ...base, editor: placed })).not.toContain("choose where");
    expect(saveBody(placed).moves).toEqual({ refined: "todo" });
  });

  test("a state that got tickets during editing asks where they go and keeps its id", () => {
    const loaded = view();
    const editor = ok(moveState(loadEditor(loaded, {}, {}), "todo", { x: 0, y: 0 }));
    const fresh = refreshEditor(
      editor,
      loaded,
      { refined: 1 },
      { todo: ["schedule s"] },
      loaded.workflow,
    );
    const deleted = deleteState(fresh.editor, "refined");
    expect(deleted.ok).toBe(false);
    expect(isIdLocked(fresh.editor, "refined")).toBe(true);
    expect(isIdLocked(fresh.editor, "todo")).toBe(true);
    // The move made before the load is kept.
    expect(fresh.editor.workflow.layout?.todo).toEqual({ x: 0, y: 0 });
  });

  test("new loads during editing take the engine's profiles as they are now", () => {
    const loaded = view();
    const editor = ok(moveState(loadEditor(loaded, {}, {}), "todo", { x: 0, y: 0 }));
    const later = { ...view(), profiles: ["implementer", "reviewer", "security"] };
    const fresh = refreshEditor(editor, later, {}, {}, loaded.workflow);
    expect(fresh.editor.profiles).toEqual(["implementer", "reviewer", "security"]);
    // An engine without a profile list: the editor keeps its own.
    const { profiles: _, ...older } = later;
    expect(refreshEditor(editor, older, {}, {}, loaded.workflow).editor.profiles).toEqual(
      editor.profiles,
    );
  });

  test("a workflow changed elsewhere while editing is noted", () => {
    const loaded = view();
    const editor = ok(moveState(loadEditor(loaded, {}, {}), "todo", { x: 0, y: 0 }));
    const other = view();
    other.workflow = { ...other.workflow, states: other.workflow.states.slice(0, -1) };
    expect(refreshEditor(editor, other, {}, {}, loaded.workflow).changedElsewhere).toBe(true);
  });

  test("ending a rename: refused when not editable or invalid; the selection follows the id", () => {
    const editor = loadEditor(view(), {}, {});
    expect(finishRenaming(editor, "refined", "Ready", false)).toEqual({
      ok: false,
      message: "The workflow can't be edited now",
    });
    const blank = finishRenaming(editor, "refined", "  ", true);
    expect(blank.ok).toBe(false);
    const done = finishRenaming(editor, "refined", "Ready", true);
    if (!done.ok) throw new Error(done.message);
    expect(done.selection).toEqual({ kind: "state", id: "ready" });
    expect(done.editor.workflow.states.some((s) => s.id === "ready")).toBe(true);
    // A state a schedule refers to keeps its id.
    const locked = loadEditor(view(), {}, { refined: ["schedule nightly"] });
    const kept = finishRenaming(locked, "refined", "Ready", true);
    expect(kept.ok && kept.selection).toEqual({ kind: "state", id: "refined" });
  });

  test("a refused save lists the engine's problems", () => {
    const error = new BoardApiError(400, "invalid_workflow", "the workflow is invalid", {
      problems: [{ field: "moves.qa", message: "nope" }, { message: "whole" }],
    });
    expect(saveProblems(error)).toEqual(["moves.qa: nope", "whole"]);
    expect(saveProblems(new Error("offline"))).toEqual(["offline"]);
  });

  test("a save refused for tickets with no place reads the tickets again", () => {
    const error = new BoardApiError(409, "unplaced_tickets", "tickets have no place", {
      states: { triage: ["DASH-1"] },
      problems: [{ field: "moves.triage", message: "DASH-1 is in triage: choose where it goes" }],
    });
    expect(needsTicketReload(error)).toBe(true);
    expect(saveProblems(error)).toEqual([
      "moves.triage: DASH-1 is in triage: choose where it goes",
    ]);
    expect(needsTicketReload(new BoardApiError(400, "invalid_workflow", "no"))).toBe(false);
    expect(needsTicketReload(new Error("offline"))).toBe(false);
  });

  test("the moves of a save, for its toast", () => {
    expect(movedText([])).toBeNull();
    expect(movedText([{ ticket: "DASH-4", from: "refined", to: "todo" }])).toBe(
      "Moved 1 ticket out of deleted states: DASH-4",
    );
    const many = ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"].map((ticket) => ({
      ticket,
      from: "x",
      to: "y",
    }));
    expect(movedText(many)).toBe(
      "Moved 6 tickets out of deleted states: A-1, A-2, A-3, A-4 and 2 more",
    );
  });
});

describe("canvas geometry", () => {
  test("the geometry is the shared one from packages/core", () => {
    const [shape] = arrowShapes(twoBoxes([{ from: "a", to: "b" }]));
    expect(shape?.end).toEqual({ x: 400, y: 136 });
    expect(canvasSize(twoBoxes([])).width).toBe(580 + CANVAS_MARGIN);
  });

  test("hit tests: a box's inside, its edge, an arrow, empty canvas", () => {
    const graph = twoBoxes([{ from: "a", to: "b" }]);
    const shapes = arrowShapes(graph);
    expect(hitTest(graph, shapes, { x: 130, y: 136 })).toEqual({
      kind: "box",
      id: "a",
      edge: false,
    });
    expect(hitTest(graph, shapes, { x: 218, y: 136 })).toEqual({
      kind: "box",
      id: "a",
      edge: true,
    });
    expect(hitTest(graph, shapes, { x: 300, y: 139 })).toEqual({ kind: "arrow", index: 0 });
    expect(hitTest(graph, shapes, { x: 300, y: 300 })).toBeNull();
    expect(segmentDistance({ x: 5, y: 5 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(5);
  });

  test("a new box is centred on the double-click, snapped and on the canvas", () => {
    expect(newBoxPosition({ x: 300, y: 200 })).toEqual({ x: 210, y: 160 });
    expect(newBoxPosition({ x: 10, y: 10 })).toEqual({ x: 0, y: 0 });
  });
});

describe("gestures", () => {
  const graph = twoBoxes([{ from: "a", to: "b" }]);
  const shapes = arrowShapes(graph);

  test("dragging a box moves it, snapped to the grid", () => {
    let g = pressAt(graph, shapes, { x: 100, y: 130 }, true);
    expect(g.kind).toBe("move");
    g = moveTo(g, { x: 153, y: 177 });
    expect(g.kind === "move" && g.position).toEqual({ x: 93, y: 147 });
    expect(releaseAt(g, graph, shapes, { x: 153, y: 177 })).toEqual({
      kind: "move",
      id: "a",
      position: { x: 90, y: 150 },
    });
  });

  test("a click on a box selects it; on an arrow, the transition; on empty canvas, nothing", () => {
    const click = (p: { x: number; y: number }) =>
      releaseAt(pressAt(graph, shapes, p, true), graph, shapes, p);
    expect(click({ x: 100, y: 130 })).toEqual({
      kind: "select",
      selection: { kind: "state", id: "a" },
    });
    expect(click({ x: 300, y: 137 })).toEqual({
      kind: "select",
      selection: { kind: "transition", index: 0 },
    });
    expect(click({ x: 300, y: 400 })).toEqual({ kind: "select", selection: null });
  });

  test("dragging from a box's edge to another box draws a transition", () => {
    let g = pressAt(graph, shapes, { x: 219, y: 120 }, true);
    expect(g.kind).toBe("connect");
    g = moveTo(g, { x: 450, y: 120 });
    expect(releaseAt(g, graph, shapes, { x: 450, y: 120 })).toEqual({
      kind: "connect",
      from: "a",
      to: "b",
    });
  });

  test("dragging an edge back to the same box isn't allowed; to empty canvas does nothing", () => {
    const g = moveTo(pressAt(graph, shapes, { x: 219, y: 120 }, true), { x: 100, y: 130 });
    expect(releaseAt(g, graph, shapes, { x: 100, y: 130 })).toEqual({
      kind: "refused",
      message: "A transition can't go from a state to itself",
    });
    const away = moveTo(pressAt(graph, shapes, { x: 219, y: 120 }, true), { x: 300, y: 400 });
    expect(releaseAt(away, graph, shapes, { x: 300, y: 400 })).toEqual({ kind: "none" });
  });

  test("read-only: presses only select, never move or draw", () => {
    const g = moveTo(pressAt(graph, shapes, { x: 100, y: 130 }, false), { x: 300, y: 300 });
    expect(g.kind).toBe("click");
    expect(releaseAt(g, graph, shapes, { x: 300, y: 300 })).toEqual({ kind: "none" });
    const edge = pressAt(graph, shapes, { x: 219, y: 120 }, false);
    expect(releaseAt(edge, graph, shapes, { x: 219, y: 120 })).toEqual({
      kind: "select",
      selection: { kind: "state", id: "a" },
    });
  });

  test("the selection follows edits: kept, or dropped when gone", () => {
    const editor = loadEditor(view(), {}, {});
    expect(keepSelection({ kind: "state", id: "todo" }, editor)).toEqual({
      kind: "state",
      id: "todo",
    });
    expect(keepSelection({ kind: "state", id: "gone" }, editor)).toBeNull();
    expect(keepSelection({ kind: "transition", index: 999 }, editor)).toBeNull();
    expect(keepSelection(null, editor)).toBeNull();
  });
});

describe("side panel", () => {
  test("toggles keep the order", () => {
    expect(toggle(["agent"], "human", ["human", "agent", "system"])).toEqual(["human", "agent"]);
    expect(toggle(["human", "agent"], "human", ["human", "agent", "system"])).toEqual(["agent"]);
  });

  test("effects: dispatch and review per profile, and the others", () => {
    const choices = effectChoices(["implementer"]).map(effectLabel);
    expect(choices).toEqual([
      "dispatch: implementer",
      "review: implementer",
      "notify",
      "integrate",
      "cleanup",
    ]);
    const list = toggleEffect([], { effect: "dispatch", profile: "implementer" });
    expect(list).toEqual([{ effect: "dispatch", profile: "implementer" }]);
    expect(toggleEffect(list, { effect: "dispatch", profile: "implementer" })).toEqual([]);
  });

  test("a deleted state's tickets can go to any other state", () => {
    const editor = loadEditor(view(), {}, {});
    expect(moveTargets(editor, "refined").map((s) => s.id)).not.toContain("refined");
    expect(moveTargets(editor, "refined")).toHaveLength(DEFAULT_WORKFLOW.states.length - 1);
  });

  test("a transition's title names its states", () => {
    const editor = loadEditor(view(), {}, {});
    expect(transitionTitle(editor, 0)).toBe("Triage → To do");
    const any = ok(addTransition(editor, { from: "*", to: "cancelled" }));
    expect(transitionTitle(any, any.workflow.transitions.length - 1)).toBe("Any state → Cancelled");
  });
});

describe("closing", () => {
  test("closes at once without unsaved changes, else asks inside the tab", () => {
    expect(closeAction({ dirty: false, asking: false })).toBe("close");
    expect(closeAction({ dirty: true, asking: false })).toBe("ask");
    expect(closeAction({ dirty: true, asking: true })).toBe("keep-editing");
  });

  test("its own tab is the focused one when the focused pane is this mod", () => {
    const panes = [
      { pane: "p1", mod: "board-workflow", tab: "t1" },
      { pane: "p2", tab: "t2" },
    ];
    expect(ownTab({ tab: "t1", pane: "p1" }, panes)).toBe("t1");
    expect(ownTab({ tab: "t2", pane: "p2" }, panes)).toBeNull();
    expect(ownTab(null, panes)).toBeNull();
  });
});

// ── Against the engine ────────────────────────────────────────────────────────

const FIXTURE = join(import.meta.dir, "../../test/fixtures/read-api");
const TOKEN = "test-token-0123456789";

describe("a saved custom workflow drives the board and the dispatcher", () => {
  let dir: string;
  let store: Store;
  let server: EngineServer;
  let client: BoardClient;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "board-workflow-"));
    await cp(FIXTURE, dir, { recursive: true });
    store = await Store.open({ dataDir: dir, commitInterval: 3_600_000 });
    await store.commit();
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0" });
    const io = {
      readTextFile: async () => null,
      home: () => dir,
      fetch: (url: string, init?: RequestInit) => fetch(url, init),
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

  /** The editor as the view builds it from the engine's answers. */
  async function load() {
    const [v, tickets, schedules] = await Promise.all([
      client.get(workflowPath("dash")),
      client.get(ticketsPath("dash")),
      client.get(schedulesPath("dash")),
    ]);
    return {
      view: v as WorkflowView,
      editor: loadEditor(
        v as WorkflowView,
        ticketCounts(tickets as { tickets: { status: string }[] }),
        scheduleReferences(schedules as { schedules: { id: string; spawn_into: string }[] }),
      ),
    };
  }

  test("customise, edit, save: the board's columns, the tickets and readiness follow", async () => {
    const first = await load();
    expect(first.view.customised).toBe(false);
    expect(first.view.profiles).toEqual(expect.arrayContaining(PROFILES));
    // The weekly schedule spawns into refined, and tickets are in it.
    expect(first.editor.references.refined).toEqual(["schedule weekly-deps"]);
    expect(isIdLocked(first.editor, "refined")).toBe(true);
    expect(
      saveBlocker({ editor: first.editor, baseline: "", customised: false, saving: false }),
    ).toContain("read-only");

    // Customise for this project: the effective workflow becomes the project's file.
    expect(customiseBody(first.editor)).toEqual({ workflow: toWorkflowFile(first.editor) });
    await client.request("PUT", workflowPath("dash"), customiseBody(first.editor));
    const { view: v, editor: loaded } = await load();
    expect(v.customised).toBe(true);
    const baseline = signature(loaded);

    // A new state the dispatcher watches instead of refined, whose tickets go there.
    let editor = ok(addState(loaded, { name: "Ready for agent", position: { x: 40, y: 500 } }));
    editor = ok(addTransition(editor, { from: "todo", to: "ready_for_agent" }));
    editor = ok(
      addTransition(editor, {
        from: "ready_for_agent",
        to: "in_progress",
        actor: ["agent", "human"],
        guards: ["deps_done", "not_before_passed", "capacity"],
      }),
    );
    const refused = deleteState(editor, "refined");
    expect(refused.ok === false && refused.error.code).toBe("target_required");
    editor = ok(deleteState(editor, "refined", { ticketsTo: "ready_for_agent" }));
    expect(editor.warnings.map((w) => w.message)).toEqual([
      "schedule weekly-deps refers to refined, which no longer exists",
    ]);
    expect(canSave(editor)).toBe(true);
    expect(isDirty(editor, baseline)).toBe(true);
    expect(saveBody(editor).moves).toEqual({ refined: "ready_for_agent" });
    expect(editorGraph(editor).boxes.find((b) => b.id === "ready_for_agent")).toMatchObject({
      x: 40,
      y: 500,
    });

    const saved = (await client.request("PUT", workflowPath("dash"), saveBody(editor))) as {
      moved: { ticket: string; from: string; to: string }[];
    };
    expect(saved.moved).toEqual([
      { ticket: "DASH-4", from: "refined", to: "ready_for_agent" },
      { ticket: "DASH-5", from: "refined", to: "ready_for_agent" },
    ]);

    // The board's columns are the new workflow's states.
    const board = (await client.get("/v1/projects/dash/board")) as Board;
    const columns = board.columns.map((c) => c.id);
    expect(columns).toContain("ready_for_agent");
    expect(columns).not.toContain("refined");
    const cards = board.lanes.flatMap((lane) => lane.cells.ready_for_agent ?? []);
    expect(cards.map((c) => c.key).sort()).toEqual(["DASH-4", "DASH-5"]);

    // The dispatcher's readiness uses the saved workflow: tickets in the new
    // state are ready for the agent transition into in_progress.
    const project = store.project("dash");
    if (!project) throw new Error("no project");
    const ready = readyTickets(
      store.tickets("dash"),
      store.runs().filter((r) => r.project === "dash"),
      {
        workflow: project.workflow,
        now: new Date("2026-12-01T12:00:00Z"),
        maxRounds: 3,
        humanReview: "risk",
      },
    );
    expect(ready.length).toBeGreaterThan(0);
    for (const r of ready) {
      expect(r.ticket.status).toBe("ready_for_agent");
      expect(r.to).toBe("in_progress");
    }

    // Loaded again, the saved editor has no unsaved changes.
    const again = await load();
    expect(isDirty(again.editor, signature(again.editor))).toBe(false);
    expect(again.editor.workflow.layout?.ready_for_agent).toEqual({ x: 40, y: 500 });
  });

  test("customise isn't refused for a ticket in a state the workflow lacks", async () => {
    const { editor } = await load();
    // A hand edit puts a ticket in a state no workflow has.
    const path = join(dir, "projects/dash/tickets/DASH-1.md");
    const text = await readFile(path, "utf8");
    expect(text).toContain("status: todo");
    await writeFile(path, text.replace("status: todo", "status: parked"));
    const body = customiseBody(editor);
    expect(body).not.toHaveProperty("moves");
    const answer = (await client.request("PUT", workflowPath("dash"), body)) as {
      moved: { ticket: string; from: string; to: string }[];
    };
    // The workflow's first todo state takes it, as before moves were checked.
    expect(answer.moved).toEqual([{ ticket: "DASH-1", from: "parked", to: "triage" }]);
    expect(store.hasProjectWorkflow("dash")).toBe(true);
    expect(store.ticket("dash", "DASH-1")?.status).toBe("triage");
  });

  test("a save the engine refuses leaves the project's workflow as it was", async () => {
    const { editor } = await load();
    await client
      .request("PUT", workflowPath("dash"), {
        workflow: toWorkflowFile(editor),
        moves: { triage: "nowhere" },
      })
      .then(
        () => {
          throw new Error("accepted");
        },
        (error) => {
          expect(saveProblems(error)[0]).toStartWith("moves.triage:");
        },
      );
    expect(store.hasProjectWorkflow("dash")).toBe(false);
  });
});
