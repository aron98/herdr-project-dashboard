import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_CONFIG_DEFAULTS, SETTINGS } from "@herdr-board/core";
import { type Engine, startEngine } from "@herdr-board/engine/main";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { BoardApiError, BoardClient } from "./lib/board-client.js";
import {
  accountNames,
  addAccount,
  addNode,
  addProfile,
  addSet,
  afterSave,
  buildPatch,
  builtinBelow,
  changeLine,
  chipOn,
  cloneNodes,
  closeAction,
  confirmText,
  createEditor,
  declareNodes,
  diffPaths,
  editedPaths,
  editField,
  editorKey,
  editText,
  fieldValue,
  findSettings,
  followFile,
  formatValue,
  GLOBAL_PAGES,
  getPath,
  isDirty,
  isLoopbackUrl,
  keepMine,
  localFileText,
  NODES_CHECK_PATH,
  NODES_PATH,
  namedFields,
  nodeNames,
  nodeStatus,
  onConflict,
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
  RESENDS,
  readRefusal,
  rebase,
  rebaseOnConflict,
  removeAccount,
  removeNode,
  restartNotice,
  revertEditor,
  SCHEMA_PATH,
  SETTINGS_MOD,
  SETTINGS_PATH,
  type SettingInfo,
  type SettingsEditor,
  type SettingsView,
  setNames,
  setPath,
  setSetting,
  settingLine,
  settingSections,
  sha256Hex,
  stayInFilesText,
  takeTheirs,
  tierFields,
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
    expect(pageFromProps({ project: "dash", section: "sync" })).toEqual({
      kind: "project",
      slug: "dash",
      section: "sync",
    });
    expect(pageFromProps({ page: "nodes" })).toEqual({ kind: "nodes" });
    expect(pageFromProps({ page: "profiles" })).toEqual({ kind: "profiles" });
    expect(pageFromProps({ page: "limits" })).toEqual({ kind: "limits" });
    expect(pageFromProps({ page: "nope" })).toEqual({ kind: "engine" });
    expect(pageFromProps(null)).toEqual({ kind: "engine" });
    expect(editorKey({ kind: "nodes" })).toBe("global");
    expect(editorKey({ kind: "project", slug: "dash" })).toBe("project:dash");
    expect(projectPath("a b")).toBe("/v1/projects/a%20b");
    expect(SETTINGS_MOD).toBe("board-settings");
  });

  test("the fields come from the schema: plain ones, and each node's and profile's", () => {
    const fieldsOf = (file: "global" | "project") =>
      settingSections(schema, file).flatMap((section) =>
        plainFields(section.settings).map((f) => f.path),
      );
    const global = fieldsOf("global");
    expect(global).toContain("max_agents");
    expect(global).toContain("review.human");
    expect(global).toContain("inbox.weights.human_review");
    expect(global).toContain("bind");
    expect(global).not.toContain("name");
    expect(global.some((p) => p.includes("<"))).toBe(false);

    const project = fieldsOf("project");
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

  test("the side list: the engine, then the sections in the order of need, Advanced last", () => {
    expect(GLOBAL_PAGES.map((p) => p.title)).toEqual([
      "Engine",
      "Agents",
      "Accounts",
      "Nodes",
      "Review",
      "Limits and times",
      "GitHub",
      "Permissions",
      "Project chat",
      "Advanced",
    ]);
  });

  test("the search finds settings by name, explanation and key, in every table there is", () => {
    const editor = createEditor(
      "global",
      view({
        nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
        accounts: { company: { provider: "anthropic", kind: "subscription", harness: "claude" } },
        pool: { order: ["company"] },
      }),
    );
    const find = (query: string) => findSettings(schema, editor, query);
    const paths = (query: string) => find(query).map((f) => f.field.path);
    expect(paths("stop_grace")).toEqual(["stop_grace"]);
    expect(paths("QUIET agent")).toContain("stop_grace");
    expect(paths("gpu-box roles")).toEqual(["nodes.gpu-box.roles"]);
    expect(paths("tiers light effort")).toEqual(["tiers.light.anthropic.effort"]);
    expect(find("gpu-box roles")[0]).toMatchObject({ of: "gpu-box", empty: false });
    expect(paths("no such thing")).toEqual([]);
    // Without a permission set, its settings are found once, to read about.
    expect(find("git_push")).toMatchObject([
      { empty: true, field: { path: "permissions.<name>.git_push" } },
    ]);

    const project = createEditor("project", view({ name: "Dash" }));
    const inProject = (query: string) =>
      findSettings(schema, project, query, { ...editor.base, effective: editor.base.settings });
    expect(inProject("clone gpu-box").map((f) => f.field.path)).toEqual(["nodes.gpu-box.clone"]);
    // Editing one while the project isn't linked would link it (§12.5).
    expect(inProject("sync.direction")).toMatchObject([{ empty: true }]);
    const linked = createEditor("project", view({ sync: { repo: "example/app" } }));
    expect(findSettings(schema, linked, "sync.direction")).toMatchObject([{ empty: false }]);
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

describe("a setting's line in a file of this machine", () => {
  const text = 'max_agents = 3\n# ünï 😀\n[review]\nhuman = "risk"\n';
  const version = createHash("sha256").update(text, "utf8").digest("hex");

  test("sha256Hex is the engine's file version", () => {
    for (const t of ["", "abc", text, "x".repeat(200)]) {
      expect(sha256Hex(t)).toBe(createHash("sha256").update(t, "utf8").digest("hex"));
    }
  });

  test("only an engine on loopback has its files here", () => {
    for (const url of [
      "http://127.0.0.1:7317",
      "http://localhost:7317",
      "http://[::1]:7317/",
      "https://127.0.0.2",
    ]) {
      expect(isLoopbackUrl(url)).toBe(true);
    }
    for (const url of [
      "http://homelab:7317",
      "http://10.0.0.5:7317",
      "http://127.0.0.1.homelab",
      null,
    ]) {
      expect(isLoopbackUrl(url)).toBe(false);
    }
  });

  test("the text is the engine's file only when it hashes to its version, on loopback", () => {
    expect(localFileText(text, version, "http://127.0.0.1:7317")).toBe(text);
    // A same-named file here that isn't the engine's: no line.
    expect(localFileText("max_agents = 9\n", version, "http://127.0.0.1:7317")).toBeNull();
    // A remote engine: no line, even with the same text.
    expect(localFileText(text, version, "http://homelab:7317")).toBeNull();
    expect(localFileText(null, version, "http://127.0.0.1:7317")).toBeNull();
    expect(localFileText(text, null, "http://127.0.0.1:7317")).toBeNull();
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

  test("chips light the value that applies, the file's own or the one below, for every kind", () => {
    const editor = createEditor("global", view({ review: { human: "always" } }));
    const below = (path: string) => builtinBelow(path, info(path));
    // Not in the file: the built-in value is lit, for a boolean as for an enum.
    const bind = fieldValue(editor, "allow_public_bind", below("allow_public_bind"));
    expect(bind.own).toBe(false);
    expect(chipOn("boolean", bind.value, false)).toBe(true);
    expect(chipOn("boolean", bind.value, true)).toBe(false);
    const roles = { value: ["control", "worker"], source: "builtin" as const, own: false };
    expect(chipOn("enum[]", roles.value, "worker")).toBe(true);
    expect(chipOn("enum[]", roles.value, "client")).toBe(false);
    // In the file: its own value.
    const human = fieldValue(editor, "review.human", below("review.human"));
    expect(human.own).toBe(true);
    expect(chipOn("enum", human.value, "always")).toBe(true);
    expect(chipOn("enum", human.value, "risk")).toBe(false);
    const own = fieldValue(
      setSetting(editor, "allow_public_bind", true),
      "allow_public_bind",
      below("allow_public_bind"),
    );
    expect(chipOn("boolean", own.value, true)).toBe(true);
    expect(chipOn("boolean", own.value, false)).toBe(false);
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

  test("permission sets: added, a field cleared as null, removed; one unit on a conflict", () => {
    const mail = { network: ["mail.example.com"], git_push: true };
    let editor = createEditor("global", view({ permissions: { mail } }));
    expect(setNames(editor)).toEqual(["mail"]);
    expect(addSet(editor, "mail")).toMatchObject({ ok: false });
    expect(addSet(editor, "Not an id")).toMatchObject({ ok: false });
    const added = addSet(editor, "gpu");
    if (!added.ok) throw new Error(added.message);
    expect(buildPatch(added.editor)).toEqual({ permissions: { gpu: {} } });
    editor = editField(editor, "permissions.mail.git_push", undefined);
    expect(buildPatch(editor)).toEqual({ permissions: { mail: { git_push: null } } });
    // The last field cleared leaves the set, which only Remove takes out.
    editor = editField(editor, "permissions.mail.network", undefined);
    expect(setNames(editor)).toEqual(["mail"]);
    const moved = rebase(editor, view({ permissions: { mail: { ...mail, skills: ["mail"] } } }));
    expect(moved.conflicts.map((c) => c.setting)).toEqual(["permissions.mail"]);
    editor = setSetting(editor, "permissions.mail", undefined);
    expect(buildPatch(editor)).toEqual({ permissions: null });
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
    expect(profileNames(editor, global)).toEqual([
      "implementer",
      "reviewer",
      "planner",
      "chat",
      "coder",
    ]);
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

describe("accounts (§7.11)", () => {
  const POOL = {
    accounts: { personal: { provider: "anthropic" }, api: { provider: "openai" } },
    pool: { order: ["personal", "api"] },
  };

  test("the inbox's item and the pulse's row open their page", () => {
    expect(pageFromProps({ page: "accounts" })).toEqual({ kind: "accounts" });
  });

  test("are listed in [pool] order, which adding and removing one keeps", () => {
    const editor = createEditor("global", view(POOL));
    expect(accountNames(editor)).toEqual(["personal", "api"]);
    const added = addAccount(editor, " company ");
    if (!added.ok) throw new Error(added.message);
    expect(accountNames(added.editor)).toEqual(["personal", "api", "company"]);
    expect(buildPatch(added.editor)).toEqual({
      accounts: { company: { provider: "anthropic", kind: "subscription", harness: "claude" } },
      pool: { order: ["personal", "api", "company"] },
    });
    // One removed and added again is in its old place.
    const back = addAccount(removeAccount(editor, "personal"), "personal");
    if (!back.ok) throw new Error(back.message);
    expect(accountNames(back.editor)).toEqual(["personal", "api"]);
    expect(addAccount(editor, "api").ok).toBe(false);
    expect(addAccount(editor, "My account").ok).toBe(false);
  });

  test("each tier has a model and effort per provider of the pool", () => {
    const tiers = tierFields(schema, createEditor("global", view(POOL)));
    expect(tiers.map((t) => t.tier)).toEqual(["light", "standard", "strong"]);
    expect(tiers[0]?.fields.map((f) => f.path)).toEqual([
      "tiers.light.anthropic.model",
      "tiers.light.anthropic.effort",
      "tiers.light.openai.model",
      "tiers.light.openai.effort",
    ]);
  });

  test("env is typed as NAME=value, or JSON when a value has a comma", () => {
    const env = { CLAUDE_CONFIG_DIR: "~/.claude-company", A: "1" };
    expect(editText(env, "env")).toBe("CLAUDE_CONFIG_DIR=~/.claude-company, A=1");
    expect(parseValue(editText(env, "env"), "env")).toEqual({ ok: true, value: env });
    const comma = { LIST: "a,b" };
    expect(parseValue(editText(comma, "env"), "env")).toEqual({ ok: true, value: comma });
    expect(parseValue("nothing", "env").ok).toBe(false);
    expect(parseValue('{"A": 1}', "env").ok).toBe(false);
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

describe("saving", () => {
  test("what was typed while saving is kept on top of the saved file", () => {
    const base = view({ max_agents: 3, review: { max_rounds: 3 } });
    const sent = setSetting(createEditor("global", base), "max_agents", 5);
    // Typed while the write was on its way.
    const current = setSetting(sent, "review.max_rounds", 4);
    const answer = view({ max_agents: 5, review: { max_rounds: 3 } }, { version: "v2" });
    const after = afterSave(sent, current, answer);
    expect(after.base).toBe(answer);
    expect(after.draft).toEqual({ max_agents: 5, review: { max_rounds: 4 } });
    expect(after.conflicts).toEqual([]);
    expect(buildPatch(after)).toEqual({ review: { max_rounds: 4 } });
    // A field changed again while saving: the newer value stays an edit.
    const again = afterSave(sent, setSetting(sent, "max_agents", 6), answer);
    expect(buildPatch(again)).toEqual({ max_agents: 6 });
    // Nothing typed: a fresh editor.
    const fresh = afterSave(sent, sent, answer);
    expect(isDirty(fresh)).toBe(false);
    expect(fresh.draft).toEqual(answer.settings);
  });

  test("a conflict in settings nobody edits is no conflict: the change can go again", () => {
    const editor = setSetting(createEditor("global", view({ max_agents: 3 })), "max_agents", 5);
    const quiet = rebaseOnConflict(editor, {
      version: "v2",
      settings: { max_agents: 3, stop_grace: "5m" },
    });
    expect(quiet.conflicts).toEqual([]);
    expect(quiet.base.version).toBe("v2");
    expect(writeBody(quiet)).toEqual({ patch: { max_agents: 5 }, version: "v2" });
    const loud = rebaseOnConflict(editor, { version: "v3", settings: { max_agents: 4 } });
    expect(loud.conflicts).toEqual([{ setting: "max_agents", mine: 5, theirs: 4 }]);
  });
});

describe("a conflict on writing (D117)", () => {
  const base = view({ max_agents: 3, review: { max_rounds: 3 } });
  const elsewhere = { version: "v2", settings: { max_agents: 3, review: { max_rounds: 3 }, x: 1 } };

  test("a conflict in settings nobody edits goes again on the new version", () => {
    const sent = setSetting(createEditor("global", base), "max_agents", 5);
    const step = onConflict({ attempt: 0, sent, current: sent, conflict: elsewhere });
    if (step.action !== "resend") throw new Error(`expected a resend, got ${step.action}`);
    expect(writeBody(step.sent)).toEqual({ patch: { max_agents: 5 }, version: "v2" });
    // A dry run: the editor is what was sent.
    expect(step.current).toBe(step.sent);
  });

  test("while saving, the editor (with what was typed since) follows the new version", () => {
    const sent = setSetting(createEditor("global", base), "max_agents", 5);
    const current = setSetting(sent, "review.max_rounds", 4);
    const step = onConflict({ attempt: 1, sent, current, conflict: elsewhere });
    if (step.action !== "resend") throw new Error(`expected a resend, got ${step.action}`);
    expect(writeBody(step.sent)).toEqual({ patch: { max_agents: 5 }, version: "v2" });
    expect(step.current?.base.version).toBe("v2");
    expect(step.current?.conflicts).toEqual([]);
    expect(buildPatch(step.current as NonNullable<typeof step.current>)).toEqual({
      max_agents: 5,
      review: { max_rounds: 4 },
    });
    // No editor any more (the page closed): nothing follows.
    const gone = onConflict({ attempt: 1, sent, current: undefined, conflict: elsewhere });
    expect(gone).toMatchObject({ action: "resend", current: undefined });
  });

  test("after the last resend the settings keep changing: no resend, the editor follows", () => {
    const sent = setSetting(createEditor("global", base), "max_agents", 5);
    for (let attempt = 0; attempt < RESENDS - 1; attempt++) {
      expect(onConflict({ attempt, sent, current: sent, conflict: elsewhere }).action).toBe(
        "resend",
      );
    }
    const step = onConflict({ attempt: RESENDS - 1, sent, current: sent, conflict: elsewhere });
    if (step.action !== "keep-changing")
      throw new Error(`expected keep-changing, got ${step.action}`);
    expect(step.current?.base.version).toBe("v2");
    expect(buildPatch(step.current as NonNullable<typeof step.current>)).toEqual({ max_agents: 5 });
  });

  test("a setting being sent changed elsewhere too: a conflict, at any attempt", () => {
    const sent = setSetting(createEditor("global", base), "max_agents", 5);
    const loud = { version: "v3", settings: { max_agents: 4 } };
    for (const attempt of [0, RESENDS - 1]) {
      expect(onConflict({ attempt, sent, current: sent, conflict: loud })).toEqual({
        action: "conflict",
      });
    }
    // Only an edit typed while saving conflicts: what was sent still goes again.
    const current = setSetting(sent, "review.max_rounds", 4);
    const step = onConflict({
      attempt: 0,
      sent,
      current,
      conflict: { version: "v4", settings: { max_agents: 3, review: { max_rounds: 6 } } },
    });
    expect(step.action).toBe("resend");
    if (step.action === "resend") expect(step.current?.conflicts.length).toBe(1);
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

[permissions.registries]
network = ["registry.npmjs.org"]
`;

/** Whether a setting is of the account pool (§7.11). */
function isPoolSetting({ setting }: SettingInfo): boolean {
  return /^(accounts|pool|tiers)\./.test(setting);
}

/** Whether a setting is of the GitHub App, whose number and key file go together (§8.6). */
function isGitHubSetting({ setting }: SettingInfo): boolean {
  return setting.startsWith("github.");
}

/** A valid value for a setting that differs from what applies now, for the dry run of each one. */
function sampleValue(entry: SettingInfo, path: string, editor: SettingsEditor): unknown {
  const now = getPath(editor.draft, path) ?? getPath(editor.base.effective, path) ?? entry.default;
  switch (entry.type) {
    case "boolean":
      return now !== true;
    case "integer":
      return (typeof now === "number" ? now : 2) + 1;
    case "number":
      return (typeof now === "number" ? now : 10) + 1;
    case "duration":
      return "45s";
    case "url":
      if (path === "sync.project") return "https://github.com/orgs/example/projects/1";
      return "http://homelab:7317";
    case "node":
      return path === "default_node" ? "self" : { roles: ["worker"], runtime: "gpu-box" };
    case "enum":
      // `project` would need `sync.project` too.
      if (path === "sync.status") return now === "none" ? "label" : "none";
      // An enum of one value (`sync.forge`) takes it, written out.
      return (entry.values ?? []).find((v) => v !== now) ?? entry.values?.[0];
    case "enum[]":
      return ["control", "worker", "client"];
    case "string[]":
      if (path === "permissions.approved") return ["registries"];
      if (path.endsWith(".read") || path.endsWith(".write")) return ["/opt/cache"];
      if (path.endsWith(".network")) return ["crates.io"];
      return path.endsWith(".argv") ? ["codex"] : ["gpu"];
    case "permission_set":
      return { description: "Install", network: ["crates.io"] };
    case "profile":
      return { argv: ["codex"], task: "argv", sandbox: "none" };
    case "prompt":
      return "builtin:review";
    case "path":
      return "~/src/elsewhere";
    default:
      if (path === "repo") return "git@example.com:example/elsewhere.git";
      if (path === "sync.repo") return "example/elsewhere";
      if (path.endsWith(".effort")) return "high";
      if (path.endsWith(".model")) return "opus";
      if (path.endsWith(".git_author")) return "Board <board@example.com>";
      return "sample";
  }
}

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
      update: false,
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

  test("permission sets: added and pre-approved after confirmation, which says what they add", async () => {
    const added = addSet(createEditor("global", await globalView()), "crates");
    if (!added.ok) throw new Error(added.message);
    let editor = editField(added.editor, "permissions.crates.network", ["crates.io"]);
    editor = editField(editor, "permissions.crates.git_push", true);
    const refusal = await save(editor).then(
      () => null,
      (error) => readRefusal(error),
    );
    expect(refusal).toEqual({ kind: "confirm", settings: ["permissions.crates"] });
    expect(
      confirmText("permissions.crates", getPath(editor.draft, "permissions.crates"), ["dash"]),
    ).toContain("network: crates.io; pushes to the project's remote. Pre-approved by: dash");
    await save(editor, SETTINGS_PATH, ["permissions.crates"]);

    // One field cleared leaves the others.
    editor = editField(
      createEditor("global", await globalView()),
      "permissions.crates.git_push",
      undefined,
    );
    const { saved } = await save(editor, SETTINGS_PATH, ["permissions.crates"]);
    expect(getPath(saved.settings, "permissions.crates")).toEqual({ network: ["crates.io"] });
    expect(addSet(createEditor("global", saved), "crates").ok).toBe(false);

    const project = (await client.get(projectPath("dash"))) as SettingsView;
    const approving = editField(createEditor("project", project), "permissions.approved", [
      "crates",
    ]);
    expect(confirmText("permissions.approved", ["crates"])).toContain("agents included");
    await save(approving, projectPath("dash"), ["permissions.approved"]);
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

  test("a conflict in a setting nobody edits: the same change goes on the new version", async () => {
    const editor = editField(createEditor("global", await globalView()), "max_agents", 6);
    // Another view changes another setting first.
    await save(editField(createEditor("global", await globalView()), "stop_grace", "5m"));
    const refusal = readRefusal(
      await client.request("PATCH", SETTINGS_PATH, writeBody(editor)).catch((e: unknown) => e),
    );
    if (refusal.kind !== "conflict") throw new Error(`expected a conflict: ${refusal.kind}`);
    const resent = rebaseOnConflict(editor, refusal);
    expect(resent.conflicts).toEqual([]);
    const { saved } = await save(resent);
    expect(saved.settings).toMatchObject({ max_agents: 6, stop_grace: "5m" });
  });

  test("what was typed while saving is saved next, on the new version", async () => {
    const sent = editField(createEditor("global", await globalView()), "max_agents", 5);
    const typed = editField(sent, "review.max_rounds", 4);
    const { saved } = await save(sent);
    const after = afterSave(sent, typed, saved);
    expect(buildPatch(after)).toEqual({ review: { max_rounds: 4 } });
    const { saved: again } = await save(after);
    expect(again.settings).toMatchObject({ max_agents: 5, review: { max_rounds: 4 } });
  });

  test("the engine's file version is the hash of its text, so a line is shown for it only", async () => {
    const text = await readFile(join(configDir, "config.toml"), "utf8");
    const { version } = await globalView();
    expect(sha256Hex(text)).toBe(version as string);
    const url = engine.server.url.origin;
    expect(localFileText(text, version, url)).toBe(text);
    expect(settingLine(localFileText(text, version, url), "data_dir")).toBe(2);
    expect(localFileText(`${text}\n# edited here\n`, version, url)).toBeNull();
  });

  test("every editable setting of the schema takes an edit (a dry run)", async () => {
    const globalSettings = (await globalView()).settings;
    // The pool's settings only hold together, as the App's do: they have tests of their own below.
    const editable = schema.filter((s) => s.editable && !isPoolSetting(s) && !isGitHubSetting(s));
    expect(editable.length).toBeGreaterThan(30);
    const checked: string[] = [];
    for (const entry of editable) {
      for (const file of ["global", "project"] as const) {
        if (entry.file !== file && entry.file !== "both") continue;
        const name =
          entry.setting === "nodes.<name>"
            ? "gpu-box"
            : entry.setting.startsWith("nodes.")
              ? "self"
              : entry.setting.startsWith("permissions.")
                ? "registries"
                : "implementer";
        const path = entry.setting.replace("<name>", name);
        const target = file === "global" ? SETTINGS_PATH : projectPath("dash");
        const current = (await client.get(target)) as SettingsView;
        let editor = createEditor(file, current);
        // An omac profile takes its task by `send` (§7.9).
        if (path.endsWith(".sandbox"))
          editor = editField(editor, path.replace(/sandbox$/, "task"), "send", globalSettings);
        editor = editField(editor, path, sampleValue(entry, path, editor), globalSettings);
        expect(isDirty(editor)).toBe(true);
        const answer = await dryRun(editor, target);
        if ("problems" in answer) {
          throw new Error(`${file} ${path}: ${JSON.stringify(answer.problems)}`);
        }
        const touched = answer.changes.some(
          (c) =>
            c.setting === path ||
            path.startsWith(`${c.setting}.`) ||
            c.setting.startsWith(`${path}.`),
        );
        if (!touched) throw new Error(`${file} ${path}: not in ${JSON.stringify(answer.changes)}`);
        checked.push(`${file}:${entry.setting}`);
      }
    }
    // Each editable entry, in each file it is in.
    const expected = editable.flatMap((e) =>
      e.file === "both"
        ? [`global:${e.setting}`, `project:${e.setting}`]
        : [`${e.file}:${e.setting}`],
    );
    expect(checked).toEqual(expected);
  });

  test("the GitHub App: its number and key file together; cleared, [github] goes", async () => {
    const before = await readFile(join(configDir, "config.toml"), "utf8");
    let editor = createEditor("global", await globalView());
    editor = editField(editor, "github.app_id", 123456);
    // Its number alone is refused, naming what is missing.
    const alone = readRefusal(
      await client
        .request("PATCH", SETTINGS_PATH, writeBody(editor, { dryRun: true }))
        .catch((e: unknown) => e),
    );
    expect(alone).toMatchObject({
      kind: "problems",
      problems: [{ field: "github.private_key_file" }],
    });
    editor = editField(editor, "github.private_key_file", "~/github-app.pem");
    const added = await save(editor);
    expect(added.saved.settings.github).toEqual({
      app_id: 123456,
      private_key_file: "~/github-app.pem",
    });
    editor = followFile(editor, "global", added.saved);
    for (const [path, value] of [
      ["github.person_token_file", "~/person-token"],
      ["github.poll_interval", "2m"],
    ] as const) {
      const { preview, saved } = await save(editField(editor, path, value));
      expect(preview.changes.map((c) => c.setting)).toEqual([path]);
      editor = createEditor("global", saved);
    }
    for (const info of schema.filter(isGitHubSetting)) {
      editor = editField(editor, info.setting, undefined);
    }
    const { saved } = await save(editor);
    expect(saved.settings.github).toBeUndefined();
    expect((await readFile(join(configDir, "config.toml"), "utf8")).trim()).toBe(before.trim());
  });

  test("the account pool: added as a whole, and then each of its settings takes an edit", async () => {
    let editor = createEditor("global", await globalView());
    for (const name of ["company", "personal"]) {
      const added = addAccount(editor, name);
      if (!added.ok) throw new Error(added.message);
      editor = added.editor;
    }
    for (const tier of ["light", "standard", "strong"]) {
      editor = editField(editor, `tiers.${tier}.anthropic.model`, "claude-sonnet-5-5");
    }
    const { saved } = await save(editor);
    expect(getPath(saved.settings, "pool.order")).toEqual(["company", "personal"]);

    // An account and a permission set edited together: only the set is confirmed, both are saved.
    let mixed = createEditor("global", saved);
    mixed = editField(mixed, "accounts.company.family", "other");
    mixed = editField(mixed, "permissions.registries.network", ["crates.io"]);
    const refusal = await save(mixed).then(
      () => null,
      (error) => readRefusal(error),
    );
    expect(refusal).toEqual({ kind: "confirm", settings: ["permissions.registries"] });
    const { saved: together } = await save(mixed, SETTINGS_PATH, ["permissions.registries"]);
    expect(getPath(together.settings, "accounts.company.family")).toBe("other");
    expect(getPath(together.settings, "permissions.registries.network")).toEqual(["crates.io"]);
    expect(getPath(together.settings, "pool.order")).toEqual(["company", "personal"]);
    mixed = editField(createEditor("global", together), "accounts.company.family", undefined);
    await save(mixed);

    const samples: Record<string, unknown> = {
      "accounts.<name>": { provider: "anthropic", kind: "api", harness: "claude" },
      "accounts.<name>.provider": "openai",
      "accounts.<name>.kind": "api",
      "accounts.<name>.harness": "opencode",
      "accounts.<name>.family": "other",
      "accounts.<name>.models": ["claude-sonnet-5-5"],
      "accounts.<name>.limits": ["1h"],
      "accounts.<name>.use_extra_usage": true,
      "accounts.<name>.env": { CLAUDE_CONFIG_DIR: "~/.claude-personal" },
      "pool.order": ["personal", "company"],
    };
    const entries = schema.filter(isPoolSetting);
    expect(entries.length).toBe(16);
    for (const entry of entries) {
      const name = entry.setting.startsWith("tiers.") ? "anthropic" : "personal";
      const path = entry.setting.replace("<name>", name);
      const value =
        samples[entry.setting] ?? (path.endsWith(".effort") ? "high" : "claude-opus-5-5");
      const edited = editField(createEditor("global", await globalView()), path, value);
      const answer = await dryRun(edited, SETTINGS_PATH);
      if ("problems" in answer) throw new Error(`${path}: ${JSON.stringify(answer.problems)}`);
      if (!answer.changes.some((c) => c.setting.startsWith(path))) {
        throw new Error(`${path}: not in ${JSON.stringify(answer.changes)}`);
      }
    }

    // The last account takes [pool] with it.
    editor = removeAccount(createEditor("global", await globalView()), "personal");
    editor = removeAccount(editor, "company");
    const { saved: without } = await save(editor);
    expect(without.settings.accounts).toBeUndefined();
    expect(without.settings.pool).toBeUndefined();
  });

  /** A dry run as the view sends it: confirming what the engine asks to once. */
  async function dryRun(editor: SettingsEditor, path: string) {
    let confirm: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return (await client.request(
          "PATCH",
          path,
          writeBody(editor, { dryRun: true, confirm }),
        )) as {
          changes: { setting: string }[];
        };
      } catch (error) {
        const refusal = readRefusal(error);
        if (refusal.kind === "confirm" && attempt === 0) {
          confirm = refusal.settings;
          continue;
        }
        return { problems: refusal };
      }
    }
    throw new Error("unreachable");
  }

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
