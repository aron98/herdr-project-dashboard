import { describe, expect, test } from "bun:test";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  createWorkflowSchema,
  reachableFrom,
  type Workflow,
  WorkflowFileSchema,
  WorkflowSchema,
} from "./workflow.ts";

const defaultWorkflow: Workflow = DEFAULT_WORKFLOW;

const profiles = ["implementer", "reviewer", "planner"];

function messages(value: unknown, options = {}) {
  const result = createWorkflowSchema(options).safeParse(value);
  return result.success ? [] : result.error.issues.map((i) => i.message);
}

describe("workflow", () => {
  test("accepts the default workflow", () => {
    expect(messages(defaultWorkflow, { profiles })).toEqual([]);
  });

  test("rejects a transition to or from an unknown state", () => {
    const wf = {
      ...defaultWorkflow,
      transitions: [
        ...defaultWorkflow.transitions,
        { from: "limbo", to: "nowhere", actor: ["human"] },
      ],
    };
    expect(messages(wf)).toEqual(["unknown state limbo", "unknown state nowhere"]);
  });

  test("allows from = *", () => {
    const wf = {
      ...defaultWorkflow,
      transitions: [
        ...defaultWorkflow.transitions,
        { from: "*", to: "cancelled", actor: ["human"] },
      ],
    };
    expect(messages(wf)).toEqual([]);
  });

  test("rejects a todo state from which no done state can be reached", () => {
    const wf = {
      ...defaultWorkflow,
      states: [...defaultWorkflow.states, { id: "icebox", name: "Icebox", category: "todo" }],
      transitions: [
        // `* → done` (the engine's, on a pull request merged by hand) doesn't count.
        ...defaultWorkflow.transitions,
        { from: "icebox", to: "cancelled", actor: ["human"] },
      ],
    };
    expect(messages(wf)).toEqual(["no done state can be reached from icebox"]);
    // A `*` transition the person takes is a way.
    const anywhere = {
      ...wf,
      transitions: [...wf.transitions, { from: "*", to: "done", actor: ["human"] }],
    };
    expect(messages(anywhere)).toEqual([]);
  });

  test("rejects a workflow without a done state", () => {
    const wf = {
      states: [{ id: "todo", name: "To do", category: "todo" }],
      transitions: [],
    };
    expect(messages(wf)).toEqual(["no done state can be reached from todo"]);
  });

  test("rejects a workflow without a todo state", () => {
    const wf = {
      states: [{ id: "done", name: "Done", category: "done" }],
      transitions: [],
    };
    expect(messages(wf)).toEqual(["no todo state"]);
  });

  test("rejects an effect whose profile doesn't exist", () => {
    expect(messages(defaultWorkflow, { profiles: ["implementer"] })).toEqual([
      "unknown agent profile reviewer",
    ]);
  });

  test("rejects a transition from a state to itself", () => {
    const wf = {
      ...defaultWorkflow,
      transitions: [...defaultWorkflow.transitions, { from: "todo", to: "todo", actor: ["human"] }],
    };
    expect(messages(wf)).toEqual(["transition from todo to itself"]);
  });

  test("rejects two transitions with the same from, to, actor and guards", () => {
    const wf = {
      ...defaultWorkflow,
      transitions: [
        ...defaultWorkflow.transitions,
        { from: "todo", to: "refined", actor: ["agent", "human"] },
      ],
    };
    expect(messages(wf)).toEqual(["duplicate transition todo → refined for human"]);
    const sameGuards = {
      ...defaultWorkflow,
      transitions: [
        ...defaultWorkflow.transitions,
        {
          from: "agent_review",
          to: "human_review",
          actor: ["system"],
          guards: ["review_exhausted"],
        },
      ],
    };
    expect(messages(sameGuards)).toEqual([
      "duplicate transition agent_review → human_review for system",
    ]);
  });

  test("allows the same from, to and actor with other guards (an 'or')", () => {
    const wf = {
      ...defaultWorkflow,
      transitions: [
        ...defaultWorkflow.transitions,
        { from: "todo", to: "refined", actor: ["human"], guards: ["deps_done"] },
      ],
    };
    expect(messages(wf)).toEqual([]);
  });

  test("rejects duplicate state ids, actors and guards", () => {
    const [first] = defaultWorkflow.states;
    expect(messages({ ...defaultWorkflow, states: [...defaultWorkflow.states, first] })).toEqual([
      "duplicate state triage",
    ]);
    const t = {
      from: "todo",
      to: "done",
      actor: ["human", "human"],
      guards: ["deps_done", "deps_done"],
    };
    expect(messages({ ...defaultWorkflow, transitions: [t] })).toEqual(
      expect.arrayContaining(["duplicate entry human", "duplicate entry deps_done"]),
    );
  });

  test.each([
    ["an unknown category", { states: [{ id: "x", name: "X", category: "blocked" }] }],
    [
      "an unknown guard",
      { transitions: [{ from: "todo", to: "done", actor: ["human"], guards: ["sunny"] }] },
    ],
    ["an unknown actor", { transitions: [{ from: "todo", to: "done", actor: ["robot"] }] }],
    ["no actor", { transitions: [{ from: "todo", to: "done", actor: [] }] }],
    [
      "an unknown effect",
      { states: [{ id: "x", name: "X", category: "done", on_enter: [{ effect: "deploy" }] }] },
    ],
    [
      "dispatch without a profile",
      { states: [{ id: "x", name: "X", category: "done", on_enter: [{ effect: "dispatch" }] }] },
    ],
    [
      "an unknown state field",
      { states: [{ id: "x", name: "X", category: "done", colour: "red" }] },
    ],
    ["no states", { states: [] }],
    ["a blank state name", { states: [{ id: "x", name: " ", category: "done" }] }],
  ])("rejects %s", (_, override) => {
    expect(WorkflowSchema.safeParse({ ...defaultWorkflow, ...override }).success).toBe(false);
  });

  test.each([
    ["a layout without y", { layout: { todo: { x: 1 } } }],
    ["a layout with a non-numeric x", { layout: { todo: { x: "1", y: 2 } } }],
    ["a layout with an unknown field", { layout: { todo: { x: 1, y: 2, w: 3 } } }],
  ])("rejects %s", (_, override) => {
    expect(WorkflowFileSchema.safeParse(override).success).toBe(false);
  });

  test("ignores the layout in validation", () => {
    const wf = { ...defaultWorkflow, layout: { ghost: { x: 1, y: 2 } } };
    expect(messages(wf)).toEqual([]);
  });

  test("reachableFrom follows transitions, including from = *", () => {
    expect(reachableFrom(defaultWorkflow, "triage").sort()).toEqual([
      "agent_review",
      "cancelled",
      "done",
      "human_review",
      "in_progress",
      "merging",
      "refined",
      "todo",
      "triage",
    ]);
    expect(reachableFrom({ transitions: [{ from: "*", to: "b", actor: ["human"] }] }, "a")).toEqual(
      ["a", "b"],
    );
  });
});

describe("workflow file", () => {
  test("sections are optional, so an override can replace only some", () => {
    expect(WorkflowFileSchema.parse({ transitions: [] })).toEqual({ transitions: [] });
    expect(WorkflowFileSchema.parse({})).toEqual({});
  });

  test("rejects unknown sections", () => {
    expect(WorkflowFileSchema.safeParse({ stages: [] }).success).toBe(false);
  });
});
