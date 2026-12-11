import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_CONFIG_DEFAULTS, SETTINGS } from "@herdr-board/core";
import { type Engine, startEngine } from "@herdr-board/engine/main";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { BoardApiError, BoardClient } from "./lib/board-client.js";
import {
  addNode,
  addProfile,
  buildPatch,
  builtinBelow,
  changeLine,
  cloneNodes,
  closeAction,
  confirmText,
  createEditor,
  declareNodes,
  diffPaths,
  editedPaths,
  editField,
  editorKey,
  fieldValue,
  followFile,
  formatValue,
  getPath,
  isDirty,
  keepMine,
  NODES_CHECK_PATH,
  NODES_PATH,
  namedFields,
  nodeNames,
  nodeStatus,
  otherProblems,
  overrideProfile,
  ownTab,
  pageFromProps,
  parseValue,
  plainFields,
  problemsFor,
  profileNames,
  profileOf,
  projectBelow,
  projectPath,
  readRefusal,
  rebase,
  removeNode,
  restartNotice,
  revertEditor,
  SCHEMA_PATH,
  SETTINGS_MOD,
  SETTINGS_PATH,
  type SettingInfo,
  type SettingsEditor,
  type SettingsView,
  setPath,
  setSetting,
  settingLine,
  stayInFilesText,
  takeTheirs,
  toggled,
  writeBody,
} from "./settings.js";

const schema = SETTINGS as readonly SettingInfo[];
const info = (setting: string) => schema.find((s) => s.setting === setting);

function view(settings: Record<string, unknown>, extra: Partial<SettingsView> = {}): SettingsView {
  return { file: "/home/me/.config/herdr-board/config.toml", version: "v1", settings, ...extra };
}

describe("pages", () => {
  test("the props open a project, a global page, or the engine's page", () => {
    expect(pageFromProps({ project: " dash " })).toEqual({ kind: "project", slug: "dash" });
    expect(pageFromProps({ page: "nodes" })).toEqual({ kind: "nodes" });
    expect(pageFromProps({ page: "profiles" })).toEqual({ kind: "profiles" });
    expect(pageFromProps({ page: "nope" })).toEqual({ kind: "engine" });
    expect(pageFromProps(null)).toEqual({ kind: "engine" });
    expect(editorKey({ kind: "nodes" })).toBe("global");
    expect(editorKey({ kind: "project", slug: "dash" })).toBe("project:dash");
    expect(projectPath("a b")).toBe("/v1/projects/a%20b");
    expect(SETTINGS_MOD).toBe("board-settings");
  });

  test("the fields come from the schema: plain ones, and each node's and profile's", () => {
    const global = plainFields(schema, "global").map((f) => f.path);
    expect(global).toContain("max_agents");
    expect(global).toContain("review.human");
    expect(global).toContain("inbox.weights.human_review");
    expect(global).toContain("bind");
    expect(global).not.toContain("name");
    expect(global.some((p) => p.includes("<"))).toBe(false);

    const project = plainFields(schema, "project").map((f) => f.path);
    expect(project).toContain("name");
    expect(project).toContain("integrate.mode");
    expect(project).toContain("max_agents");
    expect(project).not.toContain("bind");

    expect(namedFields(schema, "global", "nodes", "gpu-box").map((f) => f.path)).toEqual([
      "nodes.gpu-box.roles",
      "nodes.gpu-box.runtime",
      "nodes.gpu-box.max_agents",
      "nodes.gpu-box.capabilities",
      "nodes.gpu-box.engine_url",
      "nodes.gpu-box.git_author",
    ]);
    expect(namedFields(schema, "project", "nodes", "gpu-box").map((f) => f.path)).toEqual([
      "nodes.gpu-box.clone",
    ]);
    expect(namedFields(schema, "global", "agents", "coder").map((f) => f.path)).toContain(
      "agents.coder.sandbox",
    );
  });

  test("settings that stay in files say why and where", () => {
    const bind = info("bind") as SettingInfo;
    expect(bind.editable).toBe(false);
    const text = stayInFilesText(bind, "/home/me/.config/herdr-board/config.toml");
    expect(text).toContain("lock the views out");
    expect(text).toContain("Change it in /home/me/.config/herdr-board/config.toml.");
    expect(stayInFilesText(bind, "/x/config.toml", 4)).toContain(
      "Change it in /x/config.toml, line 4.",
    );
  });

  test("settingLine finds a setting's line, in its table", () => {
    const text =
      '# comment\nbind = "127.0.0.1:7317"\n\n[review]\nhuman = "risk"\n[nodes."gpu-box"]\nroles = ["worker"]\n';
    expect(settingLine(text, "bind")).toBe(2);
    expect(settingLine(text, "review.human")).toBe(5);
    expect(settingLine(text, "human")).toBeNull();
    expect(settingLine(text, "nodes.gpu-box.roles")).toBe(7);
    expect(settingLine(text, "data_dir")).toBeNull();
    expect(settingLine(null, "bind")).toBeNull();
  });
});

describe("values", () => {
  test("are shown as text", () => {
    expect(formatValue(undefined)).toBe("");
    expect(formatValue(["claude", "--model"])).toBe("claude, --model");
    expect(formatValue(["a,b"])).toBe('["a,b"]');
    expect(formatValue([])).toBe("[]");
    expect(formatValue(3)).toBe("3");
    expect(formatValue({ a: 1 })).toBe('{"a":1}');
  });

  test("are read by their type; an empty field takes the setting out", () => {
    expect(parseValue("", "integer")).toEqual({ ok: true, value: undefined });
    expect(parseValue(" 4 ", "integer")).toEqual({ ok: true, value: 4 });
    expect(parseValue("4.5", "integer")).toEqual({ ok: false, message: "must be a whole number" });
    expect(parseValue("0.5", "number")).toEqual({ ok: true, value: 0.5 });
    expect(parseValue("x", "number").ok).toBe(false);
    expect(parseValue("true", "boolean")).toEqual({ ok: true, value: true });
    expect(parseValue("yes", "boolean").ok).toBe(false);
    expect(parseValue("claude, --model, opus", "string[]")).toEqual({
      ok: true,
      value: ["claude", "--model", "opus"],
    });
    expect(parseValue('["a,b", "c"]', "string[]")).toEqual({ ok: true, value: ["a,b", "c"] });
    expect(parseValue("[1]", "string[]").ok).toBe(false);
    expect(parseValue(" 2m ", "duration")).toEqual({ ok: true, value: "2m" });
  });

  test("paths are read, set and removed; empty tables go, own nodes and profiles stay", () => {
    const root = { review: { human: "risk" }, agents: { coder: { argv: ["x"] } } };
    expect(getPath(root, "review.human")).toBe("risk");
    expect(getPath(root, "review.nope")).toBeUndefined();
    expect(setPath(root, "review.human", undefined)).toEqual({
      agents: { coder: { argv: ["x"] } },
    });
    expect(setPath(root, "agents.coder.argv", undefined)).toEqual({
      review: { human: "risk" },
      agents: { coder: {} },
    });
    expect(setPath(root, "agents.coder", undefined)).toEqual({ review: { human: "risk" } });
    expect(
      setPath({ nodes: { a: { clone: "/x" } } }, "nodes.a.clone", undefined, ["agents"]),
    ).toEqual({});
    expect(setPath({}, "a.b.c", 1)).toEqual({ a: { b: { c: 1 } } });
    expect(root.review.human).toBe("risk"); // unchanged
  });

  test("diffPaths lists the leaves that differ", () => {
    expect(diffPaths({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 }, d: [1] })).toEqual(["b.c", "d"]);
    expect(diffPaths({ agents: { x: { argv: ["a"], task: "argv" } } }, {})).toEqual([
      "agents.x.argv",
      "agents.x.task",
    ]);
  });

  test("toggled adds or takes out a value of a list", () => {
    expect(toggled(["control"], "worker")).toEqual(["control", "worker"]);
    expect(toggled(["control", "worker"], "control")).toEqual(["worker"]);
    expect(toggled(undefined, "worker")).toEqual(["worker"]);
  });
});

describe("the draft and its patch", () => {
  test("changes only what is edited; null takes a setting out", () => {
    let editor = createEditor("global", view({ max_agents: 3, review: { human: "risk" } }));
    expect(isDirty(editor)).toBe(false);
    editor = setSetting(editor, "max_agents", 5);
    editor = setSetting(editor, "review.human", undefined);
    editor = setSetting(editor, "inbox.weights.due", 4);
    expect(buildPatch(editor)).toEqual({
      max_agents: 5,
      review: null,
      inbox: { weights: { due: 4 } },
    });
    expect(editedPaths(editor)).toEqual(["inbox.weights.due", "max_agents", "review.human"]);
    expect(writeBody(editor, { dryRun: true, confirm: ["allow_public_bind"] })).toEqual({
      patch: { max_agents: 5, review: null, inbox: { weights: { due: 4 } } },
      version: "v1",
      confirm: ["allow_public_bind"],
      dry_run: true,
    });
    expect(isDirty(revertEditor(editor))).toBe(false);
  });

  test("a profile and a node of config.toml are sent whole", () => {
    let editor = createEditor(
      "global",
      view({
        agents: { coder: { argv: ["claude"], task: "argv", sandbox: "omac" } },
        nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
      }),
    );
    editor = editField(editor, "agents.coder.argv", ["codex"]);
    editor = editField(editor, "nodes.gpu-box.max_agents", 4);
    expect(buildPatch(editor)).toEqual({
      agents: { coder: { argv: ["codex"], task: "argv", sandbox: "omac" } },
      nodes: { "gpu-box": { roles: ["worker"], max_agents: 4 } },
    });
  });

  test("a project's clones are merged field by field", () => {
    let editor = createEditor("project", view({ nodes: { self: { clone: "~/src/dash" } } }));
    editor = editField(editor, "nodes.gpu-box.clone", "/srv/dash");
    editor = editField(editor, "nodes.self.clone", undefined);
    expect(buildPatch(editor)).toEqual({
      nodes: { self: null, "gpu-box": { clone: "/srv/dash" } },
    });
  });
});

describe("where a value comes from", () => {
  test("the file's own value, else the one below", () => {
    const editor = createEditor("global", view({ max_agents: 5 }));
    const below = builtinBelow("max_agents", info("max_agents"));
    expect(below).toEqual({ value: 3, source: "builtin" });
    expect(fieldValue(editor, "max_agents", below)).toEqual({
      value: 5,
      source: "global",
      own: true,
    });
    const removed = setSetting(editor, "max_agents", undefined);
    expect(fieldValue(removed, "max_agents", below)).toEqual({
      value: 3,
      source: "builtin",
      own: false,
    });
    expect(builtinBelow("agents.implementer.prompt", info("agents.<name>.prompt")).value).toBe(
      "builtin:implement",
    );
  });

  test("a project inherits the global value of settings it shares, never of its own ones", () => {
    const global = { max_agents: 6, agents: { coder: { argv: ["codex"] } } };
    expect(projectBelow("max_agents", info("max_agents"), global)).toEqual({
      value: 6,
      source: "global",
    });
    expect(projectBelow("max_reviewers", info("max_reviewers"), global)).toEqual({
      value: 2,
      source: "builtin",
    });
    expect(projectBelow("agents.coder.argv", undefined, global)).toEqual({
      value: ["codex"],
      source: "global",
    });
    expect(projectBelow("agents.reviewer.prompt", undefined, global)).toEqual({
      value: "builtin:review",
      source: "builtin",
    });
  });

  test("profiles: built-in, global or the project's own; override and remove the override", () => {
    const global = { agents: { coder: { argv: ["codex"], sandbox: "omac" } } };
    let editor = createEditor("project", view({}));
    expect(profileNames(editor, global)).toEqual(["implementer", "reviewer", "planner", "coder"]);
    expect(profileOf(editor, "coder", global)).toEqual({
      profile: { argv: ["codex"], sandbox: "omac" },
      source: "global",
      own: false,
    });
    expect(profileOf(editor, "planner", global).source).toBe("builtin");
    editor = overrideProfile(editor, "coder", global);
    expect(profileOf(editor, "coder", global)).toEqual({
      profile: { argv: ["codex"], sandbox: "omac" },
      source: "project",
      own: true,
    });
    editor = editField(editor, "agents.coder.argv", ["claude"], global);
    expect(buildPatch(editor)).toEqual({
      agents: { coder: { argv: ["claude"], sandbox: "omac" } },
    });
    // Editing a field of a profile not overridden overrides it first.
    editor = editField(editor, "agents.planner.task", "send", global);
    expect(getPath(editor.draft, "agents.planner")).toEqual({
      argv: ["claude"],
      task: "send",
      sandbox: "none",
      prompt: "builtin:plan",
    });
    editor = setSetting(editor, "agents.coder", undefined);
    expect(profileOf(editor, "coder", global).source).toBe("global");
  });

  test("a new profile needs a free id", () => {
    const editor = createEditor("global", view({}));
    expect(addProfile(editor, "Bad name", undefined)).toEqual({
      ok: false,
      message: "a profile's name is an id: a-z, 0-9, - and _",
    });
    expect(addProfile(editor, "reviewer").ok).toBe(false);
    const added = addProfile(editor, "fixer");
    if (!added.ok) throw new Error(added.message);
    expect(buildPatch(added.editor)).toEqual({
      agents: { fixer: { argv: ["claude"], task: "argv" } },
    });
  });
});

describe("nodes", () => {
  const effective = { nodes: { self: { roles: ["control", "worker"] } } };

  test("without declared nodes, self is in use and is declared before a node is added", () => {
    let editor = createEditor("global", view({}, { effective }));
    expect(nodeNames(editor)).toEqual(["self"]);
    const added = addNode(editor, "gpu-box");
    if (!added.ok) throw new Error(added.message);
    editor = added.editor;
    expect(nodeNames(editor)).toEqual(["self", "gpu-box"]);
    expect(buildPatch(editor)).toEqual({
      nodes: {
        self: { roles: ["control", "worker"] },
        "gpu-box": { roles: ["worker"], runtime: "gpu-box" },
      },
    });
    expect(addNode(editor, "gpu-box")).toEqual({
      ok: false,
      message: "there is a node gpu-box already",
    });
    expect(addNode(editor, "GPU").ok).toBe(false);
    expect(buildPatch(removeNode(editor, "gpu-box"))).toEqual({
      nodes: { self: { roles: ["control", "worker"] } },
    });
    expect(declareNodes(editor)).toBe(editor);
  });

  test("a project's clone fields are every node in use and any the project names", () => {
    const editor = createEditor("project", view({ nodes: { old: { clone: "/x" } } }));
    expect(cloneNodes(editor, effective)).toEqual(["self", "old"]);
  });

  test("a node's status, as GET /v1/nodes has it", () => {
    expect(nodeStatus(undefined).text).toBe("not checked yet");
    expect(nodeStatus({ node: "a", check_pending: true }).text).toBe("checking…");
    expect(nodeStatus({ node: "gpu-box", state: "unknown" }).text).toContain(
      "hc machine add gpu-box",
    );
    expect(nodeStatus({ node: "a", reachable: false, message: "down" })).toEqual({
      text: "down",
      tone: "blocked",
    });
    expect(nodeStatus({ node: "a", reachable: true, ready: true, running_agents: 2 })).toEqual({
      text: "ready, 2 running",
      tone: "done",
    });
  });
});

describe("the engine's answers", () => {
  test("problems, confirmation, conflicts and other refusals", () => {
    const problems = readRefusal(
      new BoardApiError(400, "invalid_settings", "invalid", {
        problems: [{ field: "max_agents", message: "must be at least 1" }, { nope: 1 }],
      }),
    );
    expect(problems).toEqual({
      kind: "problems",
      message: "invalid",
      problems: [{ field: "max_agents", message: "must be at least 1" }],
    });
    expect(
      readRefusal(
        new BoardApiError(400, "not_editable", "bind stays in files", { setting: "bind" }),
      ),
    ).toEqual({
      kind: "problems",
      message: "bind stays in files",
      problems: [{ field: "bind", message: "bind stays in files" }],
    });
    expect(
      readRefusal(
        new BoardApiError(409, "confirmation_required", "confirm", {
          settings: ["allow_public_bind"],
        }),
      ),
    ).toEqual({ kind: "confirm", settings: ["allow_public_bind"] });
    expect(
      readRefusal(
        new BoardApiError(409, "settings_conflict", "changed", {
          version: "v2",
          settings: { a: 1 },
        }),
      ),
    ).toEqual({ kind: "conflict", version: "v2", settings: { a: 1 } });
    expect(
      readRefusal(
        new BoardApiError(409, "node_in_use", "gpu-box is in use", { projects: ["dash"] }),
      ),
    ).toEqual({
      kind: "message",
      message: "gpu-box is in use; change it in these projects first: dash",
    });
    expect(readRefusal(new Error("boom"))).toEqual({ kind: "message", message: "boom" });
  });

  test("problems go to their field, or to the top of the page", () => {
    const sandbox = { field: "agents.coder.sandbox", message: "a" };
    const agents = { field: "max_agents", message: "b" };
    const general = { message: "c" };
    const list = [sandbox, agents, general];
    expect(problemsFor(list, "agents.coder")).toEqual([sandbox]);
    expect(problemsFor(list, "max_agents")).toEqual([agents]);
    expect(otherProblems(list, ["max_agents"])).toEqual([sandbox, general]);
  });

  test("the review's lines and the confirmations say what a change does", () => {
    expect(changeLine({ setting: "max_agents", from: 3, to: 5, takes_effect: "now" })).toBe(
      "max_agents: 3 → 5 (takes effect at once)",
    );
    expect(
      changeLine({
        setting: "public_url",
        from: null,
        to: "https://homelab:7317",
        takes_effect: "new_runs",
      }),
    ).toBe(
      "public_url: (not set) → https://homelab:7317 (takes effect for runs that start after the change)",
    );
    expect(confirmText("allow_public_bind")).toContain("beyond the private network");
    expect(confirmText("agents.coder.sandbox")).toContain("node user's full access");
  });

  test("the restart notice names each setting waiting for a restart", () => {
    expect(
      restartNotice([{ setting: "bind", running: "127.0.0.1:7317", file: "0.0.0.0:7317" }]),
    ).toEqual([
      "Restart the engine to use the new bind (running: 127.0.0.1:7317; in the file: 0.0.0.0:7317).",
    ]);
    expect(restartNotice(undefined)).toEqual([]);
  });
});

describe("changes made elsewhere", () => {
  const base = view({ max_agents: 3, stop_grace: "2m", agents: { coder: { argv: ["a"] } } });

  test("settings nobody edits follow; edited ones that changed too are conflicts", () => {
    let editor = createEditor("global", base);
    editor = setSetting(editor, "max_agents", 5);
    const theirs = view(
      { max_agents: 4, stop_grace: "5m", agents: { coder: { argv: ["a"] } } },
      { version: "v2" },
    );
    const rebased = rebase(editor, theirs);
    expect(rebased.base.version).toBe("v2");
    expect(rebased.draft).toEqual({
      max_agents: 5,
      stop_grace: "5m",
      agents: { coder: { argv: ["a"] } },
    });
    expect(rebased.conflicts).toEqual([{ setting: "max_agents", mine: 5, theirs: 4 }]);
    expect(buildPatch(keepMine(rebased))).toEqual({ max_agents: 5 });
    const taken = takeTheirs(rebased);
    expect(taken.conflicts).toEqual([]);
    expect(isDirty(taken)).toBe(false);
  });

  test("a profile is one setting: a change to it elsewhere conflicts with any edit of it", () => {
    let editor = createEditor("global", base);
    editor = editField(editor, "agents.coder.task", "send");
    const theirs = view(
      { max_agents: 3, stop_grace: "2m", agents: { coder: { argv: ["b"] } } },
      { version: "v2" },
    );
    const rebased = rebase(editor, theirs);
    expect(rebased.conflicts).toEqual([
      { setting: "agents.coder", mine: { argv: ["a"], task: "send" }, theirs: { argv: ["b"] } },
    ]);
    expect(getPath(takeTheirs(rebased).draft, "agents.coder")).toEqual({ argv: ["b"] });
  });

  test("a profile removed here and left alone elsewhere stays removed", () => {
    let editor = createEditor("global", base);
    editor = setSetting(editor, "agents.coder", undefined);
    const rebased = rebase(editor, view({ ...base.settings, stop_grace: "9m" }, { version: "v2" }));
    expect(rebased.conflicts).toEqual([]);
    expect(buildPatch(rebased)).toEqual({ agents: { coder: null } });
  });

  test("followFile: a fresh editor without edits, the same edits on the same version", () => {
    const fresh = followFile(undefined, "global", base);
    expect(fresh.draft).toEqual(base.settings);
    const edited = setSetting(fresh, "max_agents", 9);
    const again = followFile(edited, "global", { ...base, effective: { max_agents: 3 } });
    expect(again.draft.max_agents).toBe(9);
    expect(again.base.effective).toEqual({ max_agents: 3 });
    const moved = followFile(
      edited,
      "global",
      view({ max_agents: 3, stop_grace: "1m" }, { version: "v2" }),
    );
    expect(moved.draft).toEqual({ max_agents: 9, stop_grace: "1m" });
    expect(
      followFile(revertEditor(edited), "global", view({ x: 1 }, { version: "v3" })).draft,
    ).toEqual({
      x: 1,
    });
  });
});

describe("closing", () => {
  test("asks before dropping unsaved edits", () => {
    expect(closeAction({ dirty: false, asking: false })).toBe("close");
    expect(closeAction({ dirty: true, asking: false })).toBe("ask");
    expect(closeAction({ dirty: true, asking: true })).toBe("keep-editing");
  });

  test("closes its own tab only", () => {
    const panes = [{ pane: "p1", mod: SETTINGS_MOD, tab: "t1" }];
    expect(ownTab({ tab: "t1", pane: "p1" }, panes)).toBe("t1");
    expect(ownTab({ tab: "t2", pane: "p1" }, panes)).toBeNull();
    expect(ownTab(null, panes)).toBeNull();
  });
});

// ── Against the engine ───────────────────────────────────────────────────────

const FIXTURE = join(import.meta.dir, "../../test/fixtures/read-api");

const CONFIG = `# Engine settings, kept by hand
data_dir = "~/data"
max_agents = 3 # three at once

[review]
human = "risk"   # ask when risky
`;

describe("each setting can be edited through the engine", () => {
  let home: string;
  let configDir: string;
  let engine: Engine;
  let client: BoardClient;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "herdr-board-settings-"));
    configDir = join(home, "config");
    await mkdir(configDir, { recursive: true });
    // The projects' settings only: no tickets for the dispatcher to start.
    for (const file of ["dash/project.toml", "gateway/project.toml", "gateway/workflow.toml"]) {
      await mkdir(join(home, "data/projects", file, ".."), { recursive: true });
      await cp(join(FIXTURE, "projects", file), join(home, "data/projects", file));
    }
    await writeFile(join(configDir, "config.toml"), CONFIG);
    engine = await startEngine({
      home,
      configDir,
      bind: "127.0.0.1:0",
      runtime: (topology) => new FakeRuntime({ topology }),
      store: { commitInterval: 3_600_000, watch: false },
      nodeCheckInterval: 3_600_000,
      dispatchInterval: 3_600_000,
    });
    const token = (await readFile(join(configDir, "token"), "utf8")).trim();
    client = new BoardClient(
      {
        readTextFile: async () => null,
        home: () => home,
        fetch: (url: string, init?: RequestInit) => fetch(url, init),
        connectWebSocket: () => {
          throw new Error("not in this test");
        },
      },
      { defaults: CLIENT_CONFIG_DEFAULTS },
    );
    client.config = { url: engine.server.url.origin, token };
  });

  afterEach(async () => {
    await engine.stop();
    await rm(home, { recursive: true, force: true });
  });

  const globalView = async () => (await client.get(SETTINGS_PATH)) as SettingsView;

  /** Sends the editor's patch as the view does: a dry run, then the write. */
  async function save(editor: SettingsEditor, path = SETTINGS_PATH, confirm: string[] = []) {
    const preview = (await client.request(
      "PATCH",
      path,
      writeBody(editor, { dryRun: true, confirm }),
    )) as {
      changes: { setting: string }[];
      diff: string;
    };
    const saved = (await client.request(
      "PATCH",
      path,
      writeBody(editor, { confirm }),
    )) as SettingsView;
    return { preview, saved };
  }

  test("the schema the forms are built from", async () => {
    const answer = (await client.get(SCHEMA_PATH)) as { settings: SettingInfo[] };
    expect(answer.settings.map((s) => s.setting)).toEqual(schema.map((s) => s.setting));
  });

  test("the engine's settings: a dry run shows the change, the write keeps the comments", async () => {
    let editor = createEditor("global", await globalView());
    editor = editField(editor, "max_agents", parseValue("5", "integer").ok ? 5 : 0);
    editor = editField(editor, "review.max_rounds", 4);
    editor = editField(editor, "inbox.weights.due", 7);
    const { preview, saved } = await save(editor);
    expect(preview.changes.map((c) => c.setting).sort()).toEqual([
      "inbox.weights.due",
      "max_agents",
      "review.max_rounds",
    ]);
    expect(preview.diff).toContain("+max_agents = 5");
    const text = await readFile(join(configDir, "config.toml"), "utf8");
    expect(text).toContain("# Engine settings, kept by hand");
    expect(text).toContain('human = "risk"   # ask when risky');
    expect(followFile(editor, "global", saved).draft).toEqual(saved.settings);
    expect(isDirty(followFile(editor, "global", saved))).toBe(false);
  });

  test("a refused value comes back on its field", async () => {
    const editor = editField(createEditor("global", await globalView()), "max_agents", 0);
    const error = await client
      .request("PATCH", SETTINGS_PATH, writeBody(editor, { dryRun: true }))
      .catch((e: unknown) => e);
    const refusal = readRefusal(error);
    expect(refusal.kind).toBe("problems");
    if (refusal.kind !== "problems") return;
    expect(problemsFor(refusal.problems, "max_agents").length).toBeGreaterThan(0);
  });

  test("a setting that stays in files is refused", async () => {
    const editor = editField(createEditor("global", await globalView()), "bind", "0.0.0.0:7317");
    const refusal = readRefusal(
      await client.request("PATCH", SETTINGS_PATH, writeBody(editor)).catch((e: unknown) => e),
    );
    expect(refusal.kind).toBe("problems");
  });

  test("nodes: added, edited and removed; Check now", async () => {
    let editor = createEditor("global", await globalView());
    const added = addNode(editor, "gpu-box");
    if (!added.ok) throw new Error(added.message);
    editor = editField(added.editor, "nodes.gpu-box.max_agents", 2);
    editor = editField(editor, "nodes.gpu-box.capabilities", ["gpu"]);
    let { saved } = await save(editor);
    expect(getPath(saved.settings, "nodes.gpu-box")).toEqual({
      roles: ["worker"],
      runtime: "gpu-box",
      max_agents: 2,
      capabilities: ["gpu"],
    });
    expect(getPath(saved.settings, "nodes.self")).toEqual({ roles: ["control", "worker"] });
    const nodes = (await client.get(NODES_PATH)) as { nodes: { node: string }[] };
    expect(nodes.nodes.map((n) => n.node).sort()).toEqual(["gpu-box", "self"]);
    const checked = (await client.request("POST", NODES_CHECK_PATH)) as { nodes: unknown[] };
    expect(checked.nodes.length).toBe(2);

    editor = removeNode(followFile(editor, "global", saved), "gpu-box");
    ({ saved } = await save(editor));
    expect(getPath(saved.settings, "nodes.gpu-box")).toBeUndefined();
  });

  test("profiles: added without a sandbox only after confirmation; edited; removed", async () => {
    let editor = createEditor("global", await globalView());
    const added = addProfile(editor, "fixer");
    if (!added.ok) throw new Error(added.message);
    editor = added.editor;
    const refusal = readRefusal(
      await client
        .request("PATCH", SETTINGS_PATH, writeBody(editor, { dryRun: true }))
        .catch((e: unknown) => e),
    );
    expect(refusal).toEqual({ kind: "confirm", settings: ["agents.fixer.sandbox"] });
    let { saved } = await save(editor, SETTINGS_PATH, ["agents.fixer.sandbox"]);
    expect(getPath(saved.settings, "agents.fixer")).toEqual({ argv: ["claude"], task: "argv" });

    editor = editField(followFile(editor, "global", saved), "agents.fixer.argv", [
      "codex",
      "--full-auto",
    ]);
    ({ saved } = await save(editor));
    expect(getPath(saved.settings, "agents.fixer.argv")).toEqual(["codex", "--full-auto"]);

    editor = setSetting(followFile(editor, "global", saved), "agents.fixer", undefined);
    ({ saved } = await save(editor));
    expect(getPath(saved.settings, "agents.fixer")).toBeUndefined();
  });

  test("allow_public_bind needs confirmation and then waits for a restart", async () => {
    const editor = editField(createEditor("global", await globalView()), "allow_public_bind", true);
    const refusal = readRefusal(
      await client.request("PATCH", SETTINGS_PATH, writeBody(editor)).catch((e: unknown) => e),
    );
    expect(refusal).toEqual({ kind: "confirm", settings: ["allow_public_bind"] });
    const { saved } = await save(editor, SETTINGS_PATH, ["allow_public_bind"]);
    expect(restartNotice(saved.restart_pending)).toEqual([
      "Restart the engine to use the new allow_public_bind (running: false; in the file: true).",
    ]);
  });

  test("a change made elsewhere is a conflict; Keep mine sends the edits on the new version", async () => {
    let editor = editField(createEditor("global", await globalView()), "max_agents", 6);
    // Another view changes the same setting first.
    const other = editField(createEditor("global", await globalView()), "max_agents", 4);
    await save(other);
    const refusal = readRefusal(
      await client.request("PATCH", SETTINGS_PATH, writeBody(editor)).catch((e: unknown) => e),
    );
    expect(refusal.kind).toBe("conflict");
    if (refusal.kind !== "conflict") return;
    editor = rebase(editor, { version: refusal.version, settings: refusal.settings });
    expect(editor.conflicts).toEqual([{ setting: "max_agents", mine: 6, theirs: 4 }]);
    const { saved } = await save(keepMine(editor));
    expect(saved.settings.max_agents).toBe(6);
  });

  test("a project's settings, clones and profile overrides", async () => {
    const globalSettings = (await globalView()).settings;
    const project = (await client.get(projectPath("dash"))) as SettingsView;
    let editor = createEditor("project", project);
    editor = editField(editor, "name", "Dashboard 2");
    editor = editField(editor, "integrate.mode", "none");
    editor = editField(editor, "nodes.self.clone", "~/src/dash");
    editor = overrideProfile(editor, "reviewer", globalSettings);
    editor = editField(editor, "agents.reviewer.argv", ["codex"], globalSettings);
    // A profile of the project's own without a sandbox needs confirmation (§12.5).
    const refusal = readRefusal(
      await client
        .request("PATCH", projectPath("dash"), writeBody(editor, { dryRun: true }))
        .catch((e: unknown) => e),
    );
    expect(refusal).toEqual({ kind: "confirm", settings: ["agents.reviewer.sandbox"] });
    const { preview, saved } = await save(editor, projectPath("dash"), ["agents.reviewer.sandbox"]);
    expect(preview.changes.length).toBeGreaterThan(0);
    expect(saved.settings).toMatchObject({
      name: "Dashboard 2",
      integrate: { mode: "none" },
      nodes: { self: { clone: "~/src/dash" } },
      agents: { reviewer: { argv: ["codex"] } },
    });
    const text = await readFile(join(home, "data/projects/dash/project.toml"), "utf8");
    expect(text).toContain('key_prefix = "DASH"');

    // Remove override.
    editor = setSetting(followFile(editor, "project", saved), "agents.reviewer", undefined);
    const { saved: again } = await save(editor, projectPath("dash"));
    expect(getPath(again.settings, "agents.reviewer")).toBeUndefined();
  });

  test("a project's key prefix stays in files", async () => {
    const project = (await client.get(projectPath("dash"))) as SettingsView;
    const editor = editField(createEditor("project", project), "key_prefix", "DSH");
    const refusal = readRefusal(
      await client
        .request("PATCH", projectPath("dash"), writeBody(editor))
        .catch((e: unknown) => e),
    );
    expect(refusal.kind).toBe("problems");
  });
});
