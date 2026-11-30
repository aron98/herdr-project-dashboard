import { describe, expect, test } from "bun:test";
import {
  createWorkflowSchema,
  reachableFrom,
  type Workflow,
  WorkflowFileSchema,
  WorkflowSchema,
} from "./workflow.ts";

/** The default workflow of §6.4. */
const defaultWorkflow: Workflow = {
  states: [
    { id: "triage", name: "Triage", category: "todo", on_enter: [{ effect: "notify" }] },
    { id: "todo", name: "To do", category: "todo" },
    { id: "refined", name: "Refined", category: "todo" },
    {
      id: "in_progress",
      name: "In progress",
      category: "active",
      on_enter: [{ effect: "dispatch", profile: "implementer" }],
    },
    {
      id: "agent_review",
      name: "Agent review",
      category: "review",
      on_enter: [{ effect: "review", profile: "reviewer" }],
    },
    {
      id: "human_review",
      name: "Human review",
      category: "review",
      on_enter: [{ effect: "notify" }],
    },
    {
      id: "done",
      name: "Done",
      category: "done",
      on_enter: [{ effect: "integrate" }, { effect: "cleanup" }],
    },
    {
      id: "cancelled",
      name: "Cancelled",
      category: "cancelled",
      on_enter: [{ effect: "cleanup" }],
    },
  ],
  transitions: [
    { from: "triage", to: "todo", actor: ["human"] },
    { from: "todo", to: "refined", actor: ["human"] },
    {
      from: "refined",
      to: "in_progress",
      actor: ["agent", "human"],
      guards: ["deps_done", "not_before_passed", "capacity"],
    },
    { from: "in_progress", to: "agent_review", actor: ["agent"], guards: ["has_submission"] },
    { from: "agent_review", to: "in_progress", actor: ["system"], guards: ["review_failed"] },
    {
      from: "agent_review",
      to: "human_review",
      actor: ["system"],
      guards: ["review_passed", "not_low_risk"],
    },
    { from: "agent_review", to: "human_review", actor: ["system"], guards: ["review_exhausted"] },
    {
      from: "agent_review",
      to: "done",
      actor: ["system"],
      guards: ["review_passed", "low_risk", "auto_done_allowed"],
    },
    { from: "human_review", to: "done", actor: ["human"] },
    { from: "human_review", to: "in_progress", actor: ["human"] },
    { from: "done", to: "in_progress", actor: ["human"] },
    { from: "triage", to: "cancelled", actor: ["human"] },
    { from: "todo", to: "cancelled", actor: ["human"] },
    { from: "refined", to: "cancelled", actor: ["human"] },
  ],
  layout: { triage: { x: 0, y: 0 } },
};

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
        ...defaultWorkflow.transitions,
        { from: "icebox", to: "cancelled", actor: ["human"] },
      ],
    };
    expect(messages(wf)).toEqual(["no done state can be reached from icebox"]);
  });

  test("rejects a workflow without a done state", () => {
    const wf = {
      states: [{ id: "todo", name: "To do", category: "todo" }],
      transitions: [],
    };
    expect(messages(wf)).toEqual(["no done state can be reached from todo"]);
  });

  test("rejects an effect whose profile doesn't exist", () => {
    expect(messages(defaultWorkflow, { profiles: ["implementer"] })).toEqual([
      "unknown agent profile reviewer",
    ]);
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
