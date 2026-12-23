import { describe, expect, test } from "bun:test";
import {
  editedUnits,
  editedValue,
  editsPatch,
  editUnit,
  inputText,
  inputValue,
  keepMine,
  problemsOf,
  type SettingEdits,
  setEdit,
  settingConflicts,
  settingText,
  takeTheirs,
  withValueAt,
} from "./edit.ts";

const GLOBAL = {
  max_agents: 3,
  review: { human: "risk" },
  agents: { implementer: { argv: ["claude"], sandbox: "omac", task: "send" } },
  nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
};

describe("editUnit", () => {
  test("a profile, and in config.toml a node, is edited as a whole", () => {
    expect(editUnit("global", "agents.implementer.argv")).toBe("agents.implementer");
    expect(editUnit("project", "agents.implementer.sandbox")).toBe("agents.implementer");
    expect(editUnit("global", "nodes.gpu-box.max_agents")).toBe("nodes.gpu-box");
    expect(editUnit("project", "nodes.gpu-box.clone")).toBe("nodes.gpu-box.clone");
    expect(editUnit("global", "permissions.mail.network")).toBe("permissions.mail");
    expect(editUnit("project", "permissions.approved")).toBe("permissions.approved");
    expect(editUnit("global", "review.human")).toBe("review.human");
  });
});

describe("setEdit and editsPatch", () => {
  test("a changed value is a merge patch of that setting only", () => {
    let edits: SettingEdits = {};
    edits = setEdit("global", GLOBAL, edits, "max_agents", 5);
    edits = setEdit("global", GLOBAL, edits, "review.max_rounds", 2);
    expect(editsPatch(edits)).toEqual({ max_agents: 5, review: { max_rounds: 2 } });
    expect(editedValue("global", GLOBAL, edits, "review.human")).toBe("risk");
    expect(editedValue("global", GLOBAL, edits, "review.max_rounds")).toBe(2);
  });

  test("a value removed is null, and an edit back to the start is dropped", () => {
    let edits = setEdit("global", GLOBAL, {}, "review.human", undefined);
    expect(editsPatch(edits)).toEqual({ review: { human: null } });
    edits = setEdit("global", GLOBAL, edits, "review.human", "risk");
    expect(edits).toEqual({});
    expect(editsPatch(edits)).toEqual({});
  });

  test("a part of a profile or node sends the whole table", () => {
    let edits = setEdit("global", GLOBAL, {}, "agents.implementer.argv", ["claude", "-p"]);
    edits = setEdit("global", GLOBAL, edits, "nodes.gpu-box.max_agents", 4);
    expect(editsPatch(edits)).toEqual({
      agents: { implementer: { argv: ["claude", "-p"], sandbox: "omac", task: "send" } },
      nodes: { "gpu-box": { roles: ["worker"], max_agents: 4 } },
    });
  });

  test("a part of a profile the file doesn't set starts from the one it overrides", () => {
    const builtin = { argv: ["codex"], sandbox: "omac", task: "send" };
    const edits = setEdit("global", GLOBAL, {}, "agents.reviewer.argv", ["codex", "-q"], builtin);
    expect(editsPatch(edits)).toEqual({
      agents: { reviewer: { argv: ["codex", "-q"], sandbox: "omac", task: "send" } },
    });
  });

  test("an inherited profile edited back to where it started is no change", () => {
    const inherited = { argv: ["codex"], sandbox: "omac", task: "send" };
    const at = "agents.reviewer.argv";
    let edits = setEdit("project", {}, {}, at, ["codex", "-q"], inherited);
    expect(editedUnits(edits)).toEqual(["agents.reviewer"]);
    edits = setEdit("project", {}, edits, at, ["codex"], inherited);
    expect(edits).toEqual({});
    expect(editsPatch(edits)).toEqual({});
    // A field cleared in the copy shows, and so takes, the value it inherits.
    edits = setEdit("project", {}, {}, at, ["codex", "-q"], inherited);
    edits = setEdit("project", {}, edits, at, undefined, inherited);
    expect(edits).toEqual({});
    edits = setEdit("project", {}, {}, "agents.reviewer.task", "argv", inherited);
    edits = setEdit("project", {}, edits, at, undefined, inherited);
    expect(editsPatch(edits)).toEqual({
      agents: { reviewer: { argv: ["codex"], sandbox: "omac", task: "argv" } },
    });
    // A profile the file does set still counts as edited until it is back.
    const own = { agents: { reviewer: { argv: ["claude"] } } };
    edits = setEdit("project", own, {}, at, ["codex"], inherited);
    expect(editedUnits(edits)).toEqual(["agents.reviewer"]);
    expect(setEdit("project", own, edits, at, ["claude"], inherited)).toEqual({});
  });

  test("a permission set clears the fields taken out, and is removed whole", () => {
    const own = { permissions: { mail: { network: ["mail.example.com"], git_push: true } } };
    let edits = setEdit("global", own, {}, "permissions.mail.git_push", undefined);
    edits = setEdit("global", own, edits, "permissions.mail.skills", ["mail"]);
    expect(editsPatch(edits)).toEqual({
      permissions: {
        mail: { network: ["mail.example.com"], skills: ["mail"], git_push: null },
      },
    });
    edits = setEdit("global", own, edits, "permissions.mail", undefined);
    expect(editsPatch(edits)).toEqual({ permissions: { mail: null } });
    edits = setEdit("global", {}, {}, "permissions.empty", {});
    expect(editsPatch(edits)).toEqual({ permissions: { empty: {} } });
  });

  test("a profile or node removed is null", () => {
    let edits = setEdit("global", GLOBAL, {}, "agents.implementer", undefined);
    edits = setEdit("global", GLOBAL, edits, "nodes.gpu-box", undefined);
    expect(editsPatch(edits)).toEqual({
      agents: { implementer: null },
      nodes: { "gpu-box": null },
    });
  });

  test("a field cleared inside a profile leaves the field out of it", () => {
    const edits = setEdit("global", GLOBAL, {}, "agents.implementer.task", undefined);
    expect(editsPatch(edits)).toEqual({
      agents: { implementer: { argv: ["claude"], sandbox: "omac" } },
    });
  });

  test("a key can't reach the object prototype", () => {
    const table = withValueAt({}, "__proto__.polluted", 1) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(table)).toEqual(["__proto__"]);
  });
});

describe("conflicts", () => {
  const edits = setEdit(
    "global",
    GLOBAL,
    setEdit("global", GLOBAL, {}, "max_agents", 5),
    "review.human",
    "always",
  );

  test("only the settings being edited that changed underneath conflict", () => {
    const theirs = { ...GLOBAL, max_agents: 4, max_reviewers: 9 };
    expect(settingConflicts(edits, theirs)).toEqual([
      { setting: "max_agents", theirs: 4, mine: 5 },
    ]);
    expect(settingConflicts(edits, GLOBAL)).toEqual([]);
  });

  test("keep mine sends the edit on the new value; take theirs drops it", () => {
    const theirs = { ...GLOBAL, max_agents: 4 };
    const kept = keepMine(edits, theirs);
    expect(settingConflicts(kept, theirs)).toEqual([]);
    expect(editsPatch(kept)).toEqual({ max_agents: 5, review: { human: "always" } });
    const taken = takeTheirs(edits, theirs);
    expect(editsPatch(taken)).toEqual({ review: { human: "always" } });
  });
});

describe("problemsOf", () => {
  test("names the problems of a setting and its parts", () => {
    const problems = [
      { field: "agents.x.argv", message: "required" },
      { field: "agents.xy", message: "other" },
      { field: "max_agents", message: "must be positive" },
    ];
    expect(problemsOf(problems, "agents.x")).toEqual(["argv: required"]);
    expect(problemsOf(problems, "agents.x.argv")).toEqual(["required"]);
    expect(problemsOf(problems, "max_agents")).toEqual(["must be positive"]);
  });
});

describe("inputValue and inputText", () => {
  test("reads a form's text by the setting's type", () => {
    expect(inputValue("integer", " 4 ")).toBe(4);
    expect(inputValue("integer", "four")).toBe("four");
    expect(inputValue("number", "")).toBeUndefined();
    expect(inputValue("string[]", "claude\n\n -p \n")).toEqual(["claude", "-p"]);
    expect(inputValue("string[]", "\n")).toBeUndefined();
    expect(inputValue("boolean", "true")).toBe(true);
    expect(inputValue("duration", "30s")).toBe("30s");
    expect(inputText(["a", "b"])).toBe("a\nb");
    expect(inputText(undefined)).toBe("");
    expect(inputText(3)).toBe("3");
  });

  test("says a value in words", () => {
    expect(settingText(undefined)).toBe("not set");
    expect(settingText(["a", "b"])).toBe("a, b");
    expect(settingText({ argv: ["x"], sandbox: "omac" })).toBe("argv = x; sandbox = omac");
  });
});

describe("the account pool (§7.11)", () => {
  const POOL = {
    accounts: {
      company: { provider: "anthropic", env: { CLAUDE_CONFIG_DIR: "~/.claude-company", A: "1" } },
    },
    pool: { order: ["company"] },
    tiers: { light: { anthropic: { model: "haiku", effort: "low" } } },
  };

  test("an account, and a tier's entry for a provider, is a unit", () => {
    expect(editUnit("global", "accounts.company.env")).toBe("accounts.company");
    expect(editUnit("global", "tiers.light.anthropic.effort")).toBe("tiers.light.anthropic");
    expect(editUnit("global", "pool.order")).toBe("pool");
    expect(editUnit("project", "pool.order")).toBe("pool.order");
  });

  test("their patch names each part removed, since the engine merges them", () => {
    let edits = setEdit("global", POOL, {}, "accounts.company.env", {
      CLAUDE_CONFIG_DIR: "~/.claude-company",
    });
    edits = setEdit("global", POOL, edits, "tiers.light.anthropic.effort", undefined);
    expect(editsPatch(edits)).toEqual({
      accounts: { company: { env: { A: null } } },
      tiers: { light: { anthropic: { effort: null } } },
    });
    edits = setEdit("global", POOL, {}, "accounts.company", undefined);
    expect(editsPatch(edits)).toEqual({ accounts: { company: null } });
    const added = { provider: "openai", kind: "api", harness: "opencode" };
    edits = setEdit("global", POOL, {}, "accounts.api", added);
    expect(editsPatch(edits)).toEqual({ accounts: { api: added } });
  });

  test("a tier's entry emptied is removed, and one never filled is no edit", () => {
    let edits = setEdit("global", POOL, {}, "tiers.light.anthropic.effort", undefined);
    edits = setEdit("global", POOL, edits, "tiers.light.anthropic.model", undefined);
    expect(editsPatch(edits)).toEqual({ tiers: { light: { anthropic: null } } });
    edits = setEdit("global", POOL, {}, "tiers.light.openai.model", "gpt");
    edits = setEdit("global", POOL, edits, "tiers.light.openai.model", undefined);
    expect(edits).toEqual({});
  });

  test("[pool] goes with the last setting in it, and stays for anything else", () => {
    let edits = setEdit("global", POOL, {}, "accounts.company", undefined);
    edits = setEdit("global", POOL, edits, "pool.order", undefined);
    expect(editsPatch(edits)).toEqual({ accounts: { company: null }, pool: null });
    // Put back, or set and taken out again, it is no edit.
    edits = setEdit("global", POOL, edits, "pool.order", ["company"]);
    edits = setEdit("global", POOL, edits, "accounts.company", POOL.accounts.company);
    expect(edits).toEqual({});
    edits = setEdit("global", {}, {}, "pool.order", ["company"]);
    expect(editsPatch(edits)).toEqual({ pool: { order: ["company"] } });
    expect(setEdit("global", {}, edits, "pool.order", undefined)).toEqual({});
    const more = { ...POOL, pool: { order: ["company"], other: 1 } };
    edits = setEdit("global", more, {}, "pool.order", undefined);
    expect(editsPatch(edits)).toEqual({ pool: { order: null } });
  });

  test("env is NAME=value lines; a line that isn't one stays text for the engine to refuse", () => {
    const env = { CLAUDE_CONFIG_DIR: "~/.claude-company", FLAGS: "a=b" };
    expect(inputText(env)).toBe("CLAUDE_CONFIG_DIR=~/.claude-company\nFLAGS=a=b");
    expect(inputValue("env", inputText(env))).toEqual(env);
    expect(inputValue("env", "")).toBeUndefined();
    expect(inputValue("env", "nothing")).toBe("nothing");
  });
});
