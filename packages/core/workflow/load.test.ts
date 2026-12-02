import { describe, expect, test } from "bun:test";
import type { Workflow, WorkflowFile } from "../model/workflow.ts";
import { DEFAULT_WORKFLOW } from "./default.ts";
import {
  applyOverrides,
  loadWorkflow,
  parseWorkflowFile,
  serialiseWorkflowFile,
  validateWorkflow,
} from "./load.ts";

const profiles = ["implementer", "reviewer", "planner"];

/** A small valid workflow, written as a file replacing states and transitions. */
const SIMPLE_TOML = `
[[states]]
id = "open"
name = "Open"
category = "todo"

[[states]]
id = "doing"
name = "Doing"
category = "active"
on_enter = [{ effect = "dispatch", profile = "implementer" }]

[[states]]
id = "closed"
name = "Closed"
category = "done"
on_enter = [{ effect = "integrate" }, { effect = "cleanup" }]

[[transitions]]
from = "open"
to = "doing"
actor = ["agent", "human"]
guards = ["deps_done", "capacity"]

[[transitions]]
from = "doing"
to = "closed"
actor = ["human"]

[layout.open]
x = 0
y = 40
`;

const ids = (wf: Workflow) => wf.states.map((s) => s.id);

function ok<T>(result: { ok: true; value: T } | { ok: false; problems: unknown }): T {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.problems)}`);
  return result.value;
}

describe("applyOverrides (section replace)", () => {
  const states: WorkflowFile["states"] = [
    { id: "open", name: "Open", category: "todo" },
    { id: "closed", name: "Closed", category: "done" },
  ];
  const transitions: WorkflowFile["transitions"] = [
    { from: "open", to: "closed", actor: ["human"] },
  ];

  test("without overrides, returns a copy of the base", () => {
    const wf = applyOverrides(DEFAULT_WORKFLOW);
    expect(wf).toEqual(DEFAULT_WORKFLOW);
    expect(wf).not.toBe(DEFAULT_WORKFLOW);
    wf.states.push({ id: "x", name: "X", category: "todo" });
    expect(DEFAULT_WORKFLOW.states).toHaveLength(8);
  });

  test("a file with only transitions keeps the default states", () => {
    const wf = applyOverrides(DEFAULT_WORKFLOW, {
      transitions: [{ from: "todo", to: "done", actor: ["human"] }],
    });
    expect(wf.states).toEqual(DEFAULT_WORKFLOW.states);
    expect(wf.transitions).toEqual([{ from: "todo", to: "done", actor: ["human"] }]);
  });

  test("a file with states replaces all states, not merging them", () => {
    const wf = applyOverrides(DEFAULT_WORKFLOW, { states });
    expect(ids(wf)).toEqual(["open", "closed"]);
    expect(wf.transitions).toEqual(DEFAULT_WORKFLOW.transitions);
  });

  test("an empty transitions section replaces them with none", () => {
    expect(applyOverrides(DEFAULT_WORKFLOW, { transitions: [] }).transitions).toEqual([]);
  });

  test("the layout is replaced as a whole too", () => {
    const base = applyOverrides(DEFAULT_WORKFLOW, { layout: { todo: { x: 1, y: 2 } } });
    const wf = applyOverrides(base, { layout: { done: { x: 3, y: 4 } } });
    expect(wf.layout).toEqual({ done: { x: 3, y: 4 } });
    expect(applyOverrides(base, { states }).layout).toEqual({ todo: { x: 1, y: 2 } });
  });

  test("the project replaces the global file, section by section", () => {
    const global: WorkflowFile = { states, transitions };
    const project: WorkflowFile = {
      transitions: [
        { from: "open", to: "closed", actor: ["human"] },
        { from: "closed", to: "open", actor: ["human"] },
      ],
    };
    const wf = applyOverrides(DEFAULT_WORKFLOW, global, project);
    expect(ids(wf)).toEqual(["open", "closed"]);
    expect(wf.transitions).toEqual(project.transitions ?? []);
  });

  test("a missing or empty file changes nothing", () => {
    expect(applyOverrides(DEFAULT_WORKFLOW, null, undefined, {})).toEqual(DEFAULT_WORKFLOW);
  });
});

describe("parseWorkflowFile", () => {
  test("reads states, effects, transitions and the layout from TOML", () => {
    const file = ok(parseWorkflowFile(SIMPLE_TOML, "project"));
    expect(file.states?.[1]).toEqual({
      id: "doing",
      name: "Doing",
      category: "active",
      on_enter: [{ effect: "dispatch", profile: "implementer" }],
    });
    expect(file.transitions?.[0]).toEqual({
      from: "open",
      to: "doing",
      actor: ["agent", "human"],
      guards: ["deps_done", "capacity"],
    });
    expect(file.layout).toEqual({ open: { x: 0, y: 40 } });
  });

  test("an empty file has no sections", () => {
    expect(ok(parseWorkflowFile("", "global"))).toEqual({});
  });

  test("reports invalid TOML", () => {
    const result = parseWorkflowFile("[[states]\nid = ", "global");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatchObject({ source: "global", path: "" });
    expect(result.problems[0]?.message).toStartWith("invalid TOML: ");
  });

  test("reports schema problems with their path", () => {
    const result = parseWorkflowFile(
      '[[transitions]]\nfrom = "a"\nto = "b"\nactor = ["robot"]\n',
      "project",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => [p.source, p.path])).toEqual([
      ["project", "transitions.0.actor.0"],
    ]);
  });

  test("rejects unknown sections", () => {
    expect(parseWorkflowFile('[[stages]]\nid = "x"\n', "project").ok).toBe(false);
  });
});

describe("validateWorkflow", () => {
  test("reports every broken rule of §6.4 with its path", () => {
    const wf = {
      states: [
        { id: "open", name: "Open", category: "todo" },
        {
          id: "doing",
          name: "Doing",
          category: "active",
          on_enter: [{ effect: "review", profile: "auditor" }],
        },
        { id: "closed", name: "Closed", category: "done" },
      ],
      transitions: [
        { from: "open", to: "doing", actor: ["human"] },
        { from: "open", to: "doing", actor: ["human"] },
        { from: "doing", to: "limbo", actor: ["human"] },
      ],
    };
    const result = validateWorkflow(wf, { profiles });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual([
      { source: "effective", path: "transitions.2.to", message: "unknown state limbo" },
      {
        source: "effective",
        path: "transitions.1",
        message: "duplicate transition open → doing for human",
      },
      {
        source: "effective",
        path: "states.1.on_enter.0.profile",
        message: "unknown agent profile auditor",
      },
      {
        source: "effective",
        path: "states.0",
        message: "no done state can be reached from open",
      },
    ]);
  });

  test("ignores the layout, even for states that don't exist", () => {
    const wf = { ...DEFAULT_WORKFLOW, layout: { ghost: { x: 1, y: 2 } } };
    expect(validateWorkflow(wf, { profiles }).ok).toBe(true);
  });
});

describe("loadWorkflow", () => {
  test("without files, the effective workflow is the default", () => {
    expect(ok(loadWorkflow({ profiles }))).toEqual(DEFAULT_WORKFLOW);
    expect(ok(loadWorkflow({ global: null, project: null, profiles }))).toEqual(DEFAULT_WORKFLOW);
  });

  test("a global file replaces the default for every project", () => {
    const wf = ok(loadWorkflow({ global: SIMPLE_TOML, profiles }));
    expect(ids(wf)).toEqual(["open", "doing", "closed"]);
    expect(wf.layout).toEqual({ open: { x: 0, y: 40 } });
  });

  test("a project file replaces sections of the global one", () => {
    const project = `
[[transitions]]
from = "open"
to = "closed"
actor = ["human"]
`;
    const wf = ok(loadWorkflow({ global: SIMPLE_TOML, project, profiles }));
    expect(ids(wf)).toEqual(["open", "doing", "closed"]);
    expect(wf.transitions).toEqual([{ from: "open", to: "closed", actor: ["human"] }]);
  });

  test("a project file with only transitions keeps the default states", () => {
    const project = `
[[transitions]]
from = "*"
to = "done"
actor = ["human"]
`;
    const wf = ok(loadWorkflow({ project, profiles }));
    expect(wf.states).toEqual(DEFAULT_WORKFLOW.states);
    expect(wf.transitions).toHaveLength(1);
  });

  test("rejects an effective workflow that breaks a rule", () => {
    // Replacing only the states leaves the default transitions pointing at states
    // that no longer exist.
    const project = `
[[states]]
id = "todo"
name = "To do"
category = "todo"

[[states]]
id = "done"
name = "Done"
category = "done"
`;
    const result = loadWorkflow({ project, profiles });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The built-in transitions point at states the project file removed: the
    // project file, the higher level of the two sections, is named.
    expect(result.problems.every((p) => p.source === "project")).toBe(true);
    expect(result.problems.map((p) => p.message)).toContain("unknown state triage");
  });

  test("names the file that supplied the offending section", () => {
    const global = `
[[transitions]]
from = "todo"
to = "done"
actor = ["human"]

[[transitions]]
from = "todo"
to = "done"
actor = ["human"]
`;
    const project = `
[[states]]
id = "todo"
name = "To do"
category = "todo"
on_enter = [{ effect = "dispatch", profile = "ghost" }]

[[states]]
id = "done"
name = "Done"
category = "done"
`;
    const result = loadWorkflow({ global, project, profiles });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual([
      {
        source: "global",
        path: "transitions.1",
        message: "duplicate transition todo → done for human",
      },
      {
        source: "project",
        path: "states.0.on_enter.0.profile",
        message: "unknown agent profile ghost",
      },
    ]);
  });

  test("a problem involving states and transitions names the higher of their files", () => {
    // The project's transitions lead nowhere useful in the global states.
    const global = `
[[states]]
id = "todo"
name = "To do"
category = "todo"

[[states]]
id = "done"
name = "Done"
category = "done"
`;
    const project = `
[[transitions]]
from = "todo"
to = "nowhere"
actor = ["human"]
`;
    const result = loadWorkflow({ global, project, profiles });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual([
      { source: "project", path: "transitions.0.to", message: "unknown state nowhere" },
      { source: "project", path: "states.0", message: "no done state can be reached from todo" },
    ]);
    // The same states in the project and the transitions in the global file.
    const swapped = loadWorkflow({ global: project, project: global, profiles });
    expect(swapped.ok).toBe(false);
    if (swapped.ok) return;
    expect(swapped.problems.map((p) => p.source)).toEqual(["project", "project"]);
  });

  test("a rule broken by the built-in default names it", () => {
    const result = loadWorkflow({ profiles: ["implementer"] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual([
      {
        source: "builtin",
        path: "states.4.on_enter.0.profile",
        message: "unknown agent profile reviewer",
      },
    ]);
  });

  test("validateWorkflow on its own reports the effective workflow", () => {
    const result = validateWorkflow({ ...DEFAULT_WORKFLOW, transitions: [] }, { profiles });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.every((p) => p.source === "effective")).toBe(true);
  });

  test("checks effect profiles against the given profiles", () => {
    const result = loadWorkflow({ profiles: ["implementer"] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.message)).toEqual(["unknown agent profile reviewer"]);
  });

  test("reports problems in both files together, before building the workflow", () => {
    const result = loadWorkflow({ global: "states = 1", project: "not toml =", profiles });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.source)).toEqual(["global", "project"]);
  });
});

describe("serialiseWorkflowFile", () => {
  test("the default workflow reads back the same", () => {
    const file: WorkflowFile = {
      states: structuredClone(DEFAULT_WORKFLOW.states),
      transitions: structuredClone(DEFAULT_WORKFLOW.transitions),
      layout: { refined: { x: 240, y: 80 } },
    };
    expect(parseWorkflowFile(serialiseWorkflowFile(file), "project")).toEqual({
      ok: true,
      value: file,
    });
  });

  test("only the sections the file has are written", () => {
    const file: WorkflowFile = { transitions: structuredClone(DEFAULT_WORKFLOW.transitions) };
    const text = serialiseWorkflowFile(file);
    expect(text).not.toContain("[[states]]");
    expect(parseWorkflowFile(text, "project")).toEqual({ ok: true, value: file });
  });
});
