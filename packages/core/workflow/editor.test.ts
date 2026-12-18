import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { ID_PATTERN } from "../model/common.ts";
import { WorkflowFileSchema } from "../model/workflow.ts";
import { DEFAULT_WORKFLOW } from "./default.ts";
import {
  addState,
  addTransition,
  canSave,
  createEditor,
  deleteState,
  deleteTransition,
  deriveStateId,
  type EditResult,
  editorGraph,
  isIdLocked,
  moveState,
  renameState,
  saveBody,
  setBoardOrder,
  ticketCount,
  ticketMoves,
  toWorkflowFile,
  updateState,
  updateTransition,
  type WorkflowEditor,
} from "./editor.ts";
import { parseWorkflowFile, serialiseWorkflowFile } from "./load.ts";

const PROFILES = ["implementer", "reviewer"];

function editor(tickets: Record<string, number> = {}): WorkflowEditor {
  return createEditor(DEFAULT_WORKFLOW, { profiles: PROFILES, tickets });
}

/** The editor of a successful edit; fails the test otherwise. */
function ok(result: EditResult): WorkflowEditor {
  if (!result.ok) throw new Error(`edit refused: ${result.error.message}`);
  return result.editor;
}

function refused(result: EditResult): string {
  if (result.ok) throw new Error("edit allowed");
  return result.error.code;
}

const ids = (e: WorkflowEditor) => e.workflow.states.map((s) => s.id);
const state = (e: WorkflowEditor, id: string) => e.workflow.states.find((s) => s.id === id);

describe("createEditor", () => {
  test("starts valid on the default workflow, without changing it", () => {
    const e = editor();
    expect(e.problems).toEqual([]);
    expect(canSave(e)).toBe(true);
    expect(e.workflow).toEqual(DEFAULT_WORKFLOW);
    expect(Object.isFrozen(e.workflow)).toBe(false);
  });

  test("reports the problems of an invalid workflow at once", () => {
    const e = createEditor(DEFAULT_WORKFLOW, { profiles: ["implementer"] });
    expect(canSave(e)).toBe(false);
    expect(e.problems).toEqual([
      {
        path: "states.4.on_enter.0.profile",
        message: "unknown agent profile reviewer",
        state: "agent_review",
      },
    ]);
  });
});

describe("deriveStateId", () => {
  test("lower-cases the name and joins words with _", () => {
    expect(deriveStateId("In progress", [])).toBe("in_progress");
    expect(deriveStateId("  QA / Sign-off!  ", [])).toBe("qa_sign_off");
    expect(deriveStateId("Überprüfung", [])).toBe("uberprufung");
  });

  test("adds a suffix when the id is taken, and falls back to state", () => {
    expect(deriveStateId("Done", ["done"])).toBe("done_2");
    expect(deriveStateId("Done", ["done", "done_2"])).toBe("done_3");
    expect(deriveStateId("🚀", [])).toBe("state");
  });

  test("always gives a valid id that isn't taken", () => {
    fc.assert(
      fc.property(fc.string(), fc.array(fc.string()), (name, taken) => {
        const id = deriveStateId(name, taken);
        expect(id).toMatch(ID_PATTERN);
        expect(taken).not.toContain(id);
      }),
    );
  });
});

describe("addState", () => {
  test("derives the id from the name and goes after its category", () => {
    const e = ok(addState(editor(), { name: "QA", category: "review" }));
    expect(ids(e)).toEqual([
      "triage",
      "todo",
      "refined",
      "in_progress",
      "agent_review",
      "human_review",
      "merging",
      "qa",
      "done",
      "cancelled",
    ]);
    expect(state(e, "qa")).toEqual({ id: "qa", name: "QA", category: "review" });
    expect(e.problems).toEqual([]);
  });

  test("is a todo state by default and keeps a given position", () => {
    const e = ok(addState(editor(), { name: " Backlog ", position: { x: 10, y: 20 } }));
    expect(state(e, "backlog")).toEqual({ id: "backlog", name: "Backlog", category: "todo" });
    expect(ids(e).indexOf("backlog")).toBe(3);
    expect(e.workflow.layout).toEqual({ backlog: { x: 10, y: 20 } });
  });

  test("gives a unique id when the name is taken", () => {
    const e = ok(addState(editor(), { name: "Done", category: "done" }));
    expect(state(e, "done_2")?.name).toBe("Done");
  });

  test("a new state with no way to done is a problem", () => {
    // `* → done` (a pull request merged by hand) doesn't count as a way.
    const e = ok(addState(editor(), { name: "Icebox" }));
    expect(canSave(e)).toBe(false);
    expect(e.problems).toEqual([
      expect.objectContaining({
        state: "icebox",
        message: "no done state can be reached from icebox",
      }),
    ]);
  });

  test("refuses a blank name", () => {
    expect(refused(addState(editor(), { name: "  " }))).toBe("blank_name");
  });

  test("doesn't change the editor it was given", () => {
    const e = editor();
    ok(addState(e, { name: "QA" }));
    expect(e.workflow).toEqual(DEFAULT_WORKFLOW);
  });
});

describe("renameState", () => {
  test("changes the id with the name, in transitions and layout too, while no tickets use it", () => {
    const moved = ok(moveState(editor(), "refined", { x: 1, y: 2 }));
    const e = ok(renameState(moved, "refined", "Ready"));
    expect(state(e, "ready")?.name).toBe("Ready");
    expect(ids(e)).not.toContain("refined");
    expect(
      e.workflow.transitions.filter((t) => t.from === "ready" || t.to === "ready"),
    ).toHaveLength(3);
    expect(e.workflow.transitions.some((t) => t.from === "refined" || t.to === "refined")).toBe(
      false,
    );
    expect(e.workflow.layout).toEqual({ ready: { x: 1, y: 2 } });
    expect(e.problems).toEqual([]);
  });

  test("keeps the id once tickets use the state", () => {
    const e = ok(renameState(editor({ refined: 2 }), "refined", "Ready"));
    expect(state(e, "refined")).toMatchObject({ id: "refined", name: "Ready" });
    expect(isIdLocked(e, "refined")).toBe(true);
  });

  test("a new state's id follows each rename until tickets use it", () => {
    let e = ok(addState(editor(), { name: "Draft" }));
    e = ok(renameState(e, "draft", "Sketch"));
    e = ok(renameState(e, "sketch", "Outline"));
    expect(ids(e)).toContain("outline");
    expect(ids(e)).not.toContain("draft");
  });

  test("keeping the same name keeps the id", () => {
    const e = ok(renameState(editor(), "todo", "To do"));
    expect(ids(e)).toEqual(ids(editor()));
  });

  test("refuses a blank name or an unknown state", () => {
    expect(refused(renameState(editor(), "todo", ""))).toBe("blank_name");
    expect(refused(renameState(editor(), "nope", "X"))).toBe("unknown_state");
  });
});

describe("updateState", () => {
  test("changes category, flags and effects", () => {
    const e = ok(
      updateState(editor(), "todo", {
        category: "active",
        hidden_on_board: true,
        collapsed: true,
        on_enter: [{ effect: "notify" }],
      }),
    );
    expect(state(e, "todo")).toEqual({
      id: "todo",
      name: "To do",
      category: "active",
      hidden_on_board: true,
      collapsed: true,
      on_enter: [{ effect: "notify" }],
    });
  });

  test("false flags and empty effects are removed", () => {
    const e = ok(
      updateState(editor(), "cancelled", {
        hidden_on_board: false,
        collapsed: false,
        on_enter: [],
      }),
    );
    expect(state(e, "cancelled")).toEqual({
      id: "cancelled",
      name: "Cancelled",
      category: "cancelled",
    });
  });

  test("an unknown profile is a problem on the state", () => {
    const e = ok(
      updateState(editor(), "todo", { on_enter: [{ effect: "dispatch", profile: "ghost" }] }),
    );
    expect(e.problems).toEqual([
      {
        path: "states.1.on_enter.0.profile",
        message: "unknown agent profile ghost",
        state: "todo",
      },
    ]);
  });

  test("no todo state left is a problem on the whole", () => {
    let e = editor();
    for (const id of ["triage", "todo", "refined"])
      e = ok(updateState(e, id, { category: "active" }));
    expect(e.problems).toContainEqual({ path: "states", message: "no todo state" });
    expect(editorGraph(e).problems).toContain("no todo state");
  });

  test("refuses an unknown state", () => {
    expect(refused(updateState(editor(), "nope", { collapsed: true }))).toBe("unknown_state");
  });
});

describe("setBoardOrder", () => {
  test("moves a state in the board's column order", () => {
    const e = ok(setBoardOrder(editor(), "cancelled", 1));
    expect(ids(e)[0]).toBe("cancelled");
    expect(editorGraph(e).boxes.find((b) => b.id === "cancelled")?.order).toBe(1);
    const last = ok(setBoardOrder(editor(), "triage", 9));
    expect(ids(last).at(-1)).toBe("triage");
  });

  test("refuses an order outside the states", () => {
    expect(refused(setBoardOrder(editor(), "todo", 0))).toBe("invalid_order");
    expect(refused(setBoardOrder(editor(), "todo", 10))).toBe("invalid_order");
    expect(refused(setBoardOrder(editor(), "todo", 1.5))).toBe("invalid_order");
  });
});

describe("moveState", () => {
  test("stores the position in the layout", () => {
    let e = ok(moveState(editor(), "done", { x: 5, y: 6 }));
    e = ok(moveState(e, "done", { x: 7, y: 8 }));
    expect(e.workflow.layout).toEqual({ done: { x: 7, y: 8 } });
    expect(editorGraph(e).boxes.find((b) => b.id === "done")).toMatchObject({ x: 7, y: 8 });
  });

  test("refuses an unknown state", () => {
    expect(refused(moveState(editor(), "nope", { x: 0, y: 0 }))).toBe("unknown_state");
  });
});

describe("deleteState", () => {
  test("removes a state without tickets, its transitions and its position", () => {
    const moved = ok(moveState(editor(), "triage", { x: 1, y: 1 }));
    const e = ok(deleteState(moved, "triage"));
    expect(ids(e)).not.toContain("triage");
    expect(e.workflow.transitions.some((t) => t.from === "triage" || t.to === "triage")).toBe(
      false,
    );
    expect(e.workflow.layout).toEqual({});
    expect(e.problems).toEqual([]);
    expect(ticketMoves(e)).toEqual([]);
  });

  test("a state with tickets needs somewhere for them to go", () => {
    expect(refused(deleteState(editor({ refined: 3 }), "refined"))).toBe("target_required");
    expect(refused(deleteState(editor({ refined: 3 }), "refined", { ticketsTo: "refined" }))).toBe(
      "invalid_target",
    );
    expect(refused(deleteState(editor({ refined: 3 }), "refined", { ticketsTo: "nope" }))).toBe(
      "invalid_target",
    );
  });

  test("records where the tickets go, and locks the target's id", () => {
    const e = ok(deleteState(editor({ refined: 3 }), "refined", { ticketsTo: "todo" }));
    expect(ticketMoves(e)).toEqual([{ from: "refined", to: "todo", tickets: 3 }]);
    expect(ticketCount(e, "todo")).toBe(3);
    expect(isIdLocked(e, "todo")).toBe(true);
    const renamed = ok(renameState(e, "todo", "Backlog"));
    expect(state(renamed, "todo")?.name).toBe("Backlog");
  });

  test("tickets moved into a state that is deleted in turn follow it", () => {
    let e = editor({ refined: 3, todo: 1 });
    e = ok(deleteState(e, "refined", { ticketsTo: "todo" }));
    expect(refused(deleteState(e, "todo"))).toBe("target_required");
    e = ok(deleteState(e, "todo", { ticketsTo: "triage" }));
    expect(ticketMoves(e)).toEqual([
      { from: "refined", to: "triage", tickets: 3 },
      { from: "todo", to: "triage", tickets: 1 },
    ]);
    expect(ticketCount(e, "triage")).toBe(4);
  });

  test("a deleted state's id isn't given to a new state while tickets use it", () => {
    let e = ok(deleteState(editor({ refined: 3 }), "refined", { ticketsTo: "todo" }));
    e = ok(addState(e, { name: "Refined" }));
    expect(ids(e)).toContain("refined_2");
    expect(ids(e)).not.toContain("refined");
    e = ok(renameState(e, "in_progress", "Refined"));
    expect(ids(e)).toContain("refined_3");
  });

  test("deleting the only done state is a problem", () => {
    const e = ok(deleteState(editor(), "done"));
    expect(canSave(e)).toBe(false);
    expect(e.problems.map((p) => p.state)).toContain("triage");
  });

  test("refuses an unknown state", () => {
    expect(refused(deleteState(editor(), "nope"))).toBe("unknown_state");
  });
});

describe("addTransition", () => {
  test("adds an arrow between two boxes, by a human unless said otherwise", () => {
    const e = ok(addTransition(editor(), { from: "todo", to: "done" }));
    expect(e.workflow.transitions.at(-1)).toEqual({ from: "todo", to: "done", actor: ["human"] });
    const agent = ok(
      addTransition(editor(), {
        from: "todo",
        to: "done",
        actor: ["agent"],
        guards: ["deps_done"],
      }),
    );
    expect(agent.workflow.transitions.at(-1)).toEqual({
      from: "todo",
      to: "done",
      actor: ["agent"],
      guards: ["deps_done"],
    });
    expect(editorGraph(agent).arrows.at(-1)?.label).toBe("A · 1");
  });

  test("refuses an arrow to the same box or an unknown state", () => {
    expect(refused(addTransition(editor(), { from: "todo", to: "todo" }))).toBe("same_state");
    expect(refused(addTransition(editor(), { from: "nope", to: "todo" }))).toBe("unknown_state");
    expect(refused(addTransition(editor(), { from: "todo", to: "nope" }))).toBe("unknown_state");
  });

  test("allows from any state", () => {
    const e = ok(addTransition(editor(), { from: "*", to: "cancelled" }));
    expect(e.problems).toEqual([]);
  });

  test("a duplicate is a problem on the new arrow", () => {
    const e = ok(addTransition(editor(), { from: "triage", to: "todo" }));
    const index = e.workflow.transitions.length - 1;
    expect(e.problems).toEqual([
      expect.objectContaining({
        transition: index,
        message: "duplicate transition triage → todo for human",
      }),
    ]);
    expect(editorGraph(e).arrows[index]?.problems).toHaveLength(1);
  });
});

describe("updateTransition", () => {
  test("changes actors, guards and ends", () => {
    let e = ok(updateTransition(editor(), 0, { actor: ["human", "agent"], guards: ["deps_done"] }));
    expect(e.workflow.transitions[0]).toEqual({
      from: "triage",
      to: "todo",
      actor: ["human", "agent"],
      guards: ["deps_done"],
    });
    e = ok(updateTransition(e, 0, { guards: [], to: "refined" }));
    expect(e.workflow.transitions[0]).toEqual({
      from: "triage",
      to: "refined",
      actor: ["human", "agent"],
    });
  });

  test("no actor left is a problem on the arrow", () => {
    const e = ok(updateTransition(editor(), 0, { actor: [] }));
    expect(e.problems).toEqual([
      expect.objectContaining({ transition: 0, path: "transitions.0.actor" }),
    ]);
  });

  test("refuses an unknown transition, an unknown state or the same state", () => {
    expect(refused(updateTransition(editor(), 99, { actor: ["human"] }))).toBe(
      "unknown_transition",
    );
    expect(refused(updateTransition(editor(), 0, { to: "nope" }))).toBe("unknown_state");
    expect(refused(updateTransition(editor(), 0, { to: "triage" }))).toBe("same_state");
  });
});

describe("deleteTransition", () => {
  test("removes the arrow; losing the way to done is a problem", () => {
    const base = editor();
    const index = base.workflow.transitions.findIndex(
      (t) => t.from === "triage" && t.to === "todo",
    );
    const e = ok(deleteTransition(base, index));
    expect(e.workflow.transitions).toHaveLength(base.workflow.transitions.length - 1);
    expect(e.problems).toEqual([
      expect.objectContaining({
        state: "triage",
        message: "no done state can be reached from triage",
      }),
    ]);
  });

  test("refuses an unknown transition", () => {
    expect(refused(deleteTransition(editor(), -1))).toBe("unknown_transition");
  });
});

describe("toWorkflowFile", () => {
  test("writes every section; layout keeps only existing states", () => {
    const start = createEditor(
      { ...structuredClone(DEFAULT_WORKFLOW), layout: { gone: { x: 0, y: 0 } } },
      { profiles: PROFILES },
    );
    const e = ok(moveState(start, "done", { x: 3, y: 4 }));
    const file = toWorkflowFile(e);
    expect(file).toEqual({
      states: e.workflow.states,
      transitions: e.workflow.transitions,
      layout: { done: { x: 3, y: 4 } },
    });
    expect(WorkflowFileSchema.safeParse(file).success).toBe(true);
  });

  test("round-trips through workflow.toml after edits", () => {
    let e = ok(
      addState(editor({ refined: 1 }), {
        name: "QA",
        category: "review",
        position: { x: 1, y: 2 },
      }),
    );
    e = ok(addTransition(e, { from: "qa", to: "done", actor: ["human"] }));
    e = ok(renameState(e, "refined", "Ready"));
    const parsed = parseWorkflowFile(serialiseWorkflowFile(toWorkflowFile(e)), "project");
    expect(parsed).toEqual({ ok: true, value: toWorkflowFile(e) });
  });
});

describe("references from other files", () => {
  const referenced = () =>
    createEditor(DEFAULT_WORKFLOW, {
      profiles: PROFILES,
      references: { refined: ["schedule nightly"] },
    });

  test("a state a schedule spawns into keeps its id when renamed", () => {
    const e = ok(renameState(referenced(), "refined", "Ready"));
    expect(isIdLocked(e, "refined")).toBe(true);
    expect(state(e, "refined")?.name).toBe("Ready");
    expect(ids(e)).not.toContain("ready");
    expect(e.warnings).toEqual([]);
  });

  test("deleting it warns about the reference without disabling saving", () => {
    const e = ok(deleteState(referenced(), "refined"));
    expect(e.warnings).toEqual([
      { path: "", message: "schedule nightly refers to refined, which no longer exists" },
    ]);
  });
});

describe("saveBody", () => {
  test("carries the workflow file and the chosen moves of the deleted states", () => {
    const e = ok(deleteState(editor({ refined: 3, qa: 0 }), "refined", { ticketsTo: "todo" }));
    expect(saveBody(e)).toEqual({ workflow: toWorkflowFile(e), moves: { refined: "todo" } });
    expect(saveBody(editor()).moves).toEqual({});
  });
});
