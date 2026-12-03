import { describe, expect, test } from "bun:test";
import { DEFAULT_WORKFLOW, type Workflow } from "@herdr-board/core";
import { actorNames, effectLabel, PADDING, type WorkflowAnswer, workflowView } from "./workflow.ts";

function answer(workflow: Workflow, overrides: Partial<WorkflowAnswer> = {}): WorkflowAnswer {
  return {
    project: "dash",
    workflow,
    customised: false,
    global: false,
    profiles: [],
    ...overrides,
  };
}

const SMALL: Workflow = {
  states: [
    { id: "todo", name: "To do", category: "todo" },
    {
      id: "doing",
      name: "Doing",
      category: "active",
      on_enter: [{ effect: "dispatch", profile: "implementer" }, { effect: "notify" }],
    },
    { id: "gone", name: "Gone", category: "cancelled", hidden_on_board: true, collapsed: true },
  ],
  transitions: [
    { from: "todo", to: "doing", actor: ["agent", "human"], guards: ["deps_done", "capacity"] },
    { from: "*", to: "gone", actor: ["human"] },
  ],
};

describe("workflowView", () => {
  test("draws the default workflow: a box per state, an arrow per transition", () => {
    const view = workflowView(answer(DEFAULT_WORKFLOW));
    expect(view.boxes.map((b) => b.id)).toEqual(DEFAULT_WORKFLOW.states.map((s) => s.id));
    expect(view.arrows).toHaveLength(DEFAULT_WORKFLOW.transitions.length);
    expect(view.states.map((s) => s.order)).toEqual(DEFAULT_WORKFLOW.states.map((_, i) => i + 1));
  });

  test("lists states with their effects and flags, transitions in words", () => {
    const view = workflowView(answer(SMALL));
    expect(view.states[1]).toEqual({
      order: 2,
      id: "doing",
      name: "Doing",
      category: "active",
      effects: ["dispatch: implementer", "notify"],
      flags: [],
    });
    expect(view.states[2]?.flags).toEqual(["hidden on board", "collapsed"]);
    expect(view.transitions).toEqual([
      {
        index: 0,
        from: "To do",
        to: "Doing",
        actors: "human, agent",
        guards: ["deps_done", "capacity"],
      },
      { index: 1, from: "Any state", to: "Gone", actors: "human", guards: [] },
    ]);
  });

  test("arrows carry the editor's label and a title by state names", () => {
    const view = workflowView(answer(SMALL));
    expect(view.arrows.map((a) => [a.label, a.title])).toEqual([
      ["HA · 2", "To do → Doing"],
      ["H", "Any state → Gone"],
    ]);
    expect(view.arrows[0]?.head.split(" ")).toHaveLength(3);
  });

  test("the picture covers every box and arrow with padding, even above a * stub", () => {
    const view = workflowView(answer(SMALL));
    const { x, y, width, height } = view.viewBox;
    for (const box of view.boxes) {
      expect(box.x).toBeGreaterThanOrEqual(x + PADDING);
      expect(box.y).toBeGreaterThanOrEqual(y + PADDING);
      expect(box.x + box.width).toBeLessThanOrEqual(x + width - PADDING);
      expect(box.y + box.height).toBeLessThanOrEqual(y + height - PADDING);
    }
    const stub = view.arrows.find((a) => a.from === "*");
    expect(stub?.shape.start.y).toBeGreaterThanOrEqual(y + PADDING);
  });

  test("stored positions from [layout] are kept", () => {
    const view = workflowView(answer({ ...SMALL, layout: { doing: { x: 900, y: 500 } } }));
    expect(view.boxes.find((b) => b.id === "doing")).toMatchObject({ x: 900, y: 500 });
  });

  test("an empty workflow still has a picture", () => {
    const view = workflowView(answer({ states: [], transitions: [] }));
    expect(view.viewBox.width).toBeGreaterThan(0);
    expect(view.boxes).toEqual([]);
  });

  test("says where the workflow comes from", () => {
    expect(workflowView(answer(SMALL, { customised: true })).source).toBe(
      "This project's own workflow.",
    );
    expect(workflowView(answer(SMALL, { global: true })).source).toMatch(/^The global workflow/);
    expect(workflowView(answer(SMALL)).source).toMatch(/^The default workflow/);
  });
});

test("effects and actors in words", () => {
  expect(effectLabel({ effect: "review", profile: "reviewer" })).toBe("review: reviewer");
  expect(effectLabel({ effect: "cleanup" })).toBe("cleanup");
  expect(actorNames("HAS")).toBe("human, agent, system");
  expect(actorNames("")).toBe("");
});
