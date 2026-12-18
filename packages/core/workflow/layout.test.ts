import { describe, expect, test } from "bun:test";
import type { Workflow } from "../model/workflow.ts";
import { DEFAULT_WORKFLOW } from "./default.ts";
import { actorLetters, layoutWorkflow, WORKFLOW_LAYOUT_GRID, workflowGraph } from "./layout.ts";

const { left, top, column, row } = WORKFLOW_LAYOUT_GRID;

describe("layoutWorkflow", () => {
  test("places states in columns by category, in board order", () => {
    const positions = layoutWorkflow(DEFAULT_WORKFLOW);
    expect(positions).toEqual({
      triage: { x: left, y: top },
      todo: { x: left, y: top + row },
      refined: { x: left, y: top + 2 * row },
      in_progress: { x: left + column, y: top },
      agent_review: { x: left + 2 * column, y: top },
      human_review: { x: left + 2 * column, y: top + row },
      merging: { x: left + 2 * column, y: top + 2 * row },
      done: { x: left + 3 * column, y: top },
      cancelled: { x: left + 4 * column, y: top },
    });
  });

  test("keeps positions from [layout] and places the others around them", () => {
    const workflow: Workflow = {
      ...structuredClone(DEFAULT_WORKFLOW),
      // `todo` sits in the first free slot of its column; `triage` must skip it.
      layout: { todo: { x: left, y: top }, done: { x: 999, y: 7 }, gone: { x: 1, y: 1 } },
    };
    const positions = layoutWorkflow(workflow);
    expect(positions.todo).toEqual({ x: left, y: top });
    expect(positions.done).toEqual({ x: 999, y: 7 });
    expect(positions.triage).toEqual({ x: left, y: top + row });
    expect(positions.refined).toEqual({ x: left, y: top + 2 * row });
    expect(positions).not.toHaveProperty("gone");
  });

  test("an automatic box never overlaps a placed one, even off the grid", () => {
    const workflow: Workflow = {
      ...structuredClone(DEFAULT_WORKFLOW),
      layout: { done: { x: left + 10, y: top + 30 } },
    };
    const positions = layoutWorkflow(workflow);
    expect(positions.triage).toEqual({ x: left, y: top + row });
  });
});

describe("workflowGraph", () => {
  test("boxes carry board order, category, flags and position", () => {
    const graph = workflowGraph(DEFAULT_WORKFLOW);
    expect(graph.boxes.map((b) => [b.id, b.order])).toEqual(
      DEFAULT_WORKFLOW.states.map((s, i) => [s.id, i + 1]),
    );
    const triage = graph.boxes[0];
    expect(triage).toMatchObject({
      name: "Triage",
      category: "todo",
      collapsed: true,
      hidden_on_board: false,
      x: left,
      y: top,
      width: WORKFLOW_LAYOUT_GRID.width,
      height: WORKFLOW_LAYOUT_GRID.height,
      problems: [],
    });
    expect(graph.boxes.at(-1)?.hidden_on_board).toBe(true);
  });

  test("arrows are labelled with actor letters and a guard count", () => {
    const graph = workflowGraph(DEFAULT_WORKFLOW);
    const dispatch = graph.arrows.find((a) => a.from === "refined" && a.to === "in_progress");
    expect(dispatch).toMatchObject({ actors: "HA", guards: 3, label: "HA · 3" });
    const accept = graph.arrows.find((a) => a.from === "triage" && a.to === "todo");
    expect(accept).toMatchObject({ actors: "H", guards: 0, label: "H" });
    expect(graph.arrows.map((a) => a.index)).toEqual(DEFAULT_WORKFLOW.transitions.map((_, i) => i));
  });

  test("marks problems on the boxes and arrows they concern", () => {
    const graph = workflowGraph(DEFAULT_WORKFLOW, [
      { message: "on a state", state: "done" },
      { message: "on an arrow", transition: 2 },
      { message: "on the whole" },
    ]);
    expect(graph.boxes.find((b) => b.id === "done")?.problems).toEqual(["on a state"]);
    expect(graph.arrows[2]?.problems).toEqual(["on an arrow"]);
    expect(graph.problems).toEqual(["on the whole"]);
  });
});

test("actorLetters orders H, A, S whatever the order listed", () => {
  expect(actorLetters(["system", "human", "agent"])).toBe("HAS");
  expect(actorLetters(["agent"])).toBe("A");
});
