/**
 * Integration tests of the settings endpoints (§12.5, §13.3): `config.toml`
 * and `project.toml` read and written through the API, with validation,
 * history, conflicts, confirmation and hand edits.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Change,
  type GlobalConfig,
  parseGlobalConfig,
  type Run,
  type SettingInfo,
} from "@herdr-board/core";
import { type NodesResponse, NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import { GlobalSettings, type GlobalSettingsWrite } from "../settings/global.ts";
import { settingsVersion } from "../settings/patch.ts";
import { git } from "../store/git.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import type { ErrorBody } from "./errors.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import { apiRouter, createHandler } from "./server.ts";
import type { ProjectSettingsView, ProjectSettingsWriteView } from "./settings.ts";

const FIXTURE = join(import.meta.dir, "../../../test/fixtures/read-api");
const HUMAN = "human-token-0123456789";
const RUN_TOKEN = "run-token-0123456789";
const RUN = { id: "r_1", kind: "implement", project: "dash", ticket: "DASH-1" } as Run;

const CONFIG = `# Engine settings, kept by hand
max_agents = 3 # three at once
stop_grace = "2m"

[review]
human = "risk"   # ask when risky

# The implementer runs in no sandbox
[agents.implementer]
argv = ["claude"]

[nodes.self]
roles = ["control", "worker"]
`;

let dataDir: string;
let configDir: string;
let store: Store | undefined;
let settings: GlobalSettings | undefined;
let nodes: NodesService | undefined;
let handle: (request: Request) => Promise<Response>;
/** Lets node checks' `exec` calls finish; set while a test holds them. */
let release: (() => void) | undefined;
let held: Promise<void> | undefined;

beforeEach(async () => {
  dataDir = await tempDir();
  configDir = await mkdtemp(join(tmpdir(), "board-config-"));
  await cp(FIXTURE, dataDir, { recursive: true });
});
afterEach(async () => {
  release?.();
  await settings?.close();
  settings = undefined;
  nodes?.stop();
  await store?.close();
  store = undefined;
  await removeDir(dataDir);
  await rm(configDir, { recursive: true, force: true });
});

/** A node runtime that knows every machine and finds `board` on every node. */
function runtime(): NodeRuntime {
  return {
    machines: async () => [
      { name: "gpu-box", state: "connected", why: null, target: "dev@gpu-box", via: false },
    ],
    list: async () => [],
    exec: async () => {
      await held;
      return { code: 0, stdout: "board_version=0.0.0\n", stderr: "", timedOut: false };
    },
  } as unknown as NodeRuntime;
}

async function start(
  text: string | null = CONFIG,
  watch = false,
  linkPoll?: number,
): Promise<void> {
  if (text !== null) await writeFile(join(configDir, "config.toml"), text);
  const parsed = parseGlobalConfig(text ?? "");
  if (!parsed.ok) throw new Error("invalid test config");
  const global: GlobalConfig = parsed.value;
  store = await Store.open({ dataDir, global, commitInterval: 3_600_000 });
  await store.commit();
  const topology = Topology.fromConfig(global);
  const changes = store.changes;
  nodes = new NodesService(topology, runtime(), {
    onChecking: () => changes.record({ kind: "nodes" }),
  });
  settings = await GlobalSettings.open({
    configDir,
    store,
    topology,
    nodes,
    running: global,
    watch,
    watchDebounce: 20,
    ...(linkPoll !== undefined ? { linkPoll } : {}),
  });
  // The copy of config.toml, committed on its own.
  await store.commit();
  const context = {
    store,
    startedAt: new Date(),
    feed: DEFAULT_FEED_OPTIONS,
    nodes,
    settings,
  };
  handle = createHandler(
    apiRouter(context),
    HUMAN,
    (error) => console.error(error),
    (t) => (t === RUN_TOKEN ? RUN : undefined),
  );
}

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  status = 200,
  token = HUMAN,
): Promise<T> {
  const response = await handle(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const json = (await response.json()) as T;
  if (response.status !== status) {
    throw new Error(
      `${method} ${path}: ${response.status}, expected ${status}: ${JSON.stringify(json)}`,
    );
  }
  return json;
}

const get = <T>(path: string, status = 200) => call<T>("GET", path, undefined, status);
const patch = <T>(path: string, body: unknown, status = 200) =>
  call<T>("PATCH", path, body, status);

const configText = () => readFile(join(configDir, "config.toml"), "utf8");

async function lastCommit(): Promise<string> {
  await store?.commit();
  return (await git(dataDir, ["log", "-1", "--format=%B"])).trim();
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const until = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

function feed(): Change[] {
  return store?.changes.since(`${store.changes.epoch}.0`).changes ?? [];
}

/** Adds the profile `builder` and makes `gateway`'s workflow dispatch it; answers the new version. */
async function gatewayNeedsBuilder(): Promise<string | null> {
  let { version } = await get<GlobalSettingsWrite>("/v1/settings");
  ({ version } = await patch<GlobalSettingsWrite>("/v1/settings", {
    patch: { agents: { builder: { argv: ["claude"], sandbox: "omac", task: "send" } } },
    version,
  }));
  const workflow = structuredClone(store?.project("gateway")?.workflow);
  if (!workflow) throw new Error("no workflow");
  workflow.states[1] = {
    ...workflow.states[1],
    id: "doing",
    name: "Doing",
    category: "active",
    on_enter: [{ effect: "dispatch", profile: "builder" }],
  };
  await call("PUT", "/v1/projects/gateway/workflow", { workflow });
  return version;
}

describe("GET /v1/settings", () => {
  test("answers the file, its version, its settings, the effective ones and their sources", async () => {
    await start();
    const view = await get<GlobalSettingsWrite>("/v1/settings");
    expect(view.file).toBe(join(configDir, "config.toml"));
    expect(view.version).toBe(settingsVersion(CONFIG) as string);
    expect(view.settings).toMatchObject({ max_agents: 3, review: { human: "risk" } });
    expect(view.effective).toMatchObject({
      max_agents: 3,
      max_reviewers: 2,
      bind: "127.0.0.1:7317",
    });
    expect(view.sources).toMatchObject({ max_agents: "global", max_reviewers: "builtin" });
    expect(view.restart_pending).toEqual([]);
    // The line each setting is written on, for one that stays in files (§12.5).
    expect(view.lines).toMatchObject({
      max_agents: 2,
      stop_grace: 3,
      review: 5,
      "review.human": 6,
      "agents.implementer": 9,
      "agents.implementer.argv": 10,
    });
  });

  test("a missing config.toml reads as empty, with the version null", async () => {
    await start(null);
    const view = await get<GlobalSettingsWrite>("/v1/settings");
    expect(view.version).toBeNull();
    expect(view.settings).toEqual({});
    // The first write creates the file.
    await patch("/v1/settings", { patch: { max_agents: 2 }, version: null });
    expect(await configText()).toBe("max_agents = 2\n");
  });

  test("the schema lists every setting with how it takes effect", async () => {
    await start();
    const { settings: schema } = await get<{ settings: SettingInfo[] }>("/v1/settings/schema");
    const bind = schema.find((s) => s.setting === "bind");
    expect(bind).toMatchObject({ file: "global", editable: false, takes_effect: "restart" });
    expect(bind?.why_not).toBeString();
    expect(schema.find((s) => s.setting === "agents.<name>.sandbox")?.elevated).toBe(true);
  });
});

describe("PATCH /v1/settings", () => {
  test("changes only the named settings, keeps comments, applies and commits them", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const result = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { max_agents: 5, review: { human: "always" }, due_warning: "4d" },
      version,
    });
    expect(result.changes).toEqual([
      { setting: "max_agents", from: 3, to: 5, takes_effect: "now" },
      { setting: "review.human", from: "risk", to: "always", takes_effect: "now" },
      { setting: "due_warning", from: null, to: "4d", takes_effect: "now" },
    ]);
    expect(await configText()).toBe(
      CONFIG.replace("max_agents = 3 #", "max_agents = 5 #")
        .replace('stop_grace = "2m"\n', 'stop_grace = "2m"\ndue_warning = "4d"\n')
        .replace('human = "risk"   #', 'human = "always"   #'),
    );
    expect(result.version).toBe(settingsVersion(await configText()) as string);
    // In use at once, and on the feed.
    expect(store?.global?.max_agents).toBe(5);
    expect(feed().some((c) => c.kind === "settings")).toBe(true);
    // Committed as the person, as a copy in the data folder.
    expect(await lastCommit()).toContain("config/config.toml: human");
    expect(await readFile(join(dataDir, "config/config.toml"), "utf8")).toBe(await configText());
  });

  test("a stale version is a conflict that carries the file's current settings", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    await writeFile(join(configDir, "config.toml"), `due_warning = "1d"\n${CONFIG}`);
    const error = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { max_agents: 9 }, version },
      409,
    );
    expect(error.error.code).toBe("settings_conflict");
    expect(error.error.details?.version).toBe(settingsVersion(await configText()));
    expect(error.error.details?.settings).toMatchObject({ due_warning: "1d", max_agents: 3 });
    expect(await configText()).not.toContain("max_agents = 9");
  });

  test("a version is required", async () => {
    await start();
    const error = await patch<ErrorBody>("/v1/settings", { patch: { max_agents: 9 } }, 400);
    expect(error.error.code).toBe("invalid_request");
  });

  test("invalid settings are refused with their problems, by setting", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const error = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { max_agents: 0, nodes: { "gpu-box": { roles: ["nope"] } } }, version },
      400,
    );
    expect(error.error.code).toBe("invalid_settings");
    const fields = ((error.error.details?.problems ?? []) as { field: string }[]).map(
      (p) => p.field,
    );
    expect(fields).toContain("max_agents");
    expect(fields).toContain("nodes.gpu-box.roles.0");
    expect(await configText()).toBe(CONFIG);
  });

  test("a setting that stays in files is refused", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const error = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { bind: "127.0.0.1:9000" }, version },
      400,
    );
    expect(error.error).toMatchObject({ code: "not_editable", details: { setting: "bind" } });
  });

  test("elevated settings need confirmation; a restart setting is listed as pending", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const refused = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { allow_public_bind: true }, version },
      409,
    );
    expect(refused.error).toMatchObject({
      code: "confirmation_required",
      details: { settings: ["allow_public_bind"] },
    });
    const sandbox = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { agents: { reviewer: { argv: ["claude"] } } }, version },
      409,
    );
    expect(sandbox.error.details?.settings).toEqual(["agents.reviewer.sandbox"]);
    // A profile in the omac sandbox needs none.
    const omac = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { agents: { reviewer: { argv: ["claude"], sandbox: "omac", task: "send" } } },
      version,
    });
    const done = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { allow_public_bind: true },
      version: omac.version,
      confirm: ["allow_public_bind"],
    });
    expect(done.changes).toEqual([
      { setting: "allow_public_bind", from: null, to: true, takes_effect: "restart" },
    ]);
    expect(done.restart_pending).toEqual([
      { setting: "allow_public_bind", running: false, file: true },
    ]);
    // The engine keeps the value it started with.
    expect(store?.global?.allow_public_bind).toBeUndefined();
    const health = await get<{ restart_pending: unknown[] }>("/v1/health");
    expect(health.restart_pending).toEqual(done.restart_pending);
  });

  test("a profile is replaced as a whole and removed with null", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const replaced = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { agents: { implementer: { argv: ["opencode"], prompt: "builtin:implement" } } },
      version,
    });
    expect(replaced.settings.agents?.implementer).toEqual({
      argv: ["opencode"],
      prompt: "builtin:implement",
    });
    expect(await configText()).toContain(
      '# The implementer runs in no sandbox\n[agents.implementer]\nargv = ["opencode"]\nprompt = "builtin:implement"\n',
    );
    const removed = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { agents: { implementer: null } },
      version: replaced.version,
    });
    expect(removed.settings.agents).toEqual({});
    expect(removed.sources["agents.implementer"]).toBe("builtin");
    expect(await configText()).not.toContain("implementer");
  });

  test("removing a profile a project's workflow needs is refused", async () => {
    await start();
    const version = await gatewayNeedsBuilder();
    const error = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { agents: { builder: null } }, version },
      400,
    );
    expect(error.error.code).toBe("invalid_workflow");
  });

  test("dry_run answers the changes and the diff and writes nothing", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const result = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { stop_grace: "5m" },
      version,
      dry_run: true,
    });
    expect(result.changes).toEqual([
      { setting: "stop_grace", from: "2m", to: "5m", takes_effect: "now" },
    ]);
    expect(result.diff).toContain('-stop_grace = "2m"\n+stop_grace = "5m"\n');
    expect(result.diff).toStartWith("--- a/config.toml\n+++ b/config.toml\n@@ -1,");
    expect(await configText()).toBe(CONFIG);
    expect(store?.global?.stop_grace).toBe("2m");
    // Its version is the file's, so the real write can send it.
    expect(result.version).toBe(version);
    const written = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { stop_grace: "5m" },
      version: result.version,
    });
    expect(written.settings.stop_grace).toBe("5m");
    expect(written.warnings).toEqual([]);
  });

  test("a node added is checked at once, and takes no run until that check answers", async () => {
    await start();
    let open = () => {};
    held = new Promise<void>((resolve) => {
      open = resolve;
    });
    release = open;
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const result = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { nodes: { "gpu-box": { roles: ["worker"], max_agents: 2 } } },
      version,
    });
    expect(result.checking).toEqual(["gpu-box"]);
    expect(result.changes).toEqual([
      {
        setting: "nodes.gpu-box",
        from: null,
        to: { roles: ["worker"], max_agents: 2 },
        takes_effect: "node_check",
      },
    ]);
    const pending = await get<NodesResponse>("/v1/nodes");
    expect(pending.nodes.find((n) => n.node === "gpu-box")?.check_pending).toBe(true);
    expect(nodes?.latest()?.nodes.some((n) => n.node === "gpu-box") ?? false).toBe(false);
    expect(feed().filter((c) => c.kind === "nodes")).toHaveLength(1);
    open();
    await waitFor(() => nodes?.checking().length === 0, "the node check");
    expect(nodes?.latest()?.nodes.find((n) => n.node === "gpu-box")).toMatchObject({
      ready: true,
      check_pending: false,
    });
    expect(feed().filter((c) => c.kind === "nodes")).toHaveLength(2);
  });

  test("POST /v1/nodes/check checks every node and answers when it has ended", async () => {
    await start();
    const result = await call<NodesResponse>("POST", "/v1/nodes/check");
    expect(result.nodes.map((n) => [n.node, n.ready, n.check_pending])).toEqual([
      ["self", true, false],
    ]);
  });

  test("a node a project clones to, or with unfinished runs, can't be removed", async () => {
    await start(`${CONFIG}\n[nodes.gpu-box]\nroles = ["worker"]\n`);
    await patch("/v1/projects/dash", { nodes: { "gpu-box": { clone: "~/src/dash" } } });
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const error = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { nodes: { "gpu-box": null } }, version },
      409,
    );
    expect(error.error).toMatchObject({
      code: "node_in_use",
      details: { node: "gpu-box", runs: [], projects: ["dash"] },
    });
  });

  test("a node a project's default_node names can't be removed", async () => {
    await start(`${CONFIG}\n[nodes.gpu-box]\nroles = ["worker"]\n`);
    await patch("/v1/projects/gateway", { default_node: "gpu-box" });
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const error = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { nodes: { "gpu-box": null } }, version },
      409,
    );
    expect(error.error).toMatchObject({
      code: "node_in_use",
      details: { node: "gpu-box", runs: [], projects: ["gateway"] },
    });
    // Once the project's setting is changed, the node goes.
    await patch("/v1/projects/gateway", { default_node: null });
    const removed = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { nodes: { "gpu-box": null } },
      version,
    });
    expect(Object.keys(removed.settings.nodes ?? {})).toEqual(["self"]);
  });

  test("a run token can neither read nor write the global settings", async () => {
    await start();
    for (const [method, path] of [
      ["GET", "/v1/settings"],
      ["PATCH", "/v1/settings"],
      ["GET", "/v1/settings/schema"],
      ["POST", "/v1/nodes/check"],
      ["PATCH", "/v1/projects/dash"],
    ] as const) {
      const error = await call<ErrorBody>(method, path, {}, 403, RUN_TOKEN);
      expect(error.error.code).toBe("run_token_refused");
    }
    // It still reads its own project, without the file behind it.
    const own = await call<Record<string, unknown>>(
      "GET",
      "/v1/projects/dash",
      undefined,
      200,
      RUN_TOKEN,
    );
    expect(Object.keys(own)).toEqual(["project"]);
  });
});

describe("hand edits of config.toml", () => {
  test("a valid one is applied and committed as manual; a restart setting waits", async () => {
    await start(CONFIG, true);
    await writeFile(
      join(configDir, "config.toml"),
      CONFIG.replace("max_agents = 3", "max_agents = 7").replace(
        "# Engine settings",
        'bind = "127.0.0.1:9999"\n# Engine settings',
      ),
    );
    await waitFor(() => store?.global?.max_agents === 7, "the hand edit");
    const view = await get<GlobalSettingsWrite>("/v1/settings");
    expect(view.restart_pending).toEqual([
      { setting: "bind", running: "127.0.0.1:7317", file: "127.0.0.1:9999" },
    ]);
    expect(store?.global?.bind).toBeUndefined();
    expect(await lastCommit()).toContain("config/config.toml: manual");
  });

  test("an invalid one is reported with the file's full path, and the settings stay", async () => {
    await start(CONFIG, true);
    await writeFile(join(configDir, "config.toml"), `${CONFIG}max_agents = 0\n`);
    const path = join(configDir, "config.toml");
    await waitFor(() => (settings?.problems().length ?? 0) > 0, "the problem");
    const health = await get<{ problems: { invalid_files: { path: string }[] } }>("/v1/health");
    expect(health.problems.invalid_files.map((f) => f.path)).toContain(path);
    expect(store?.global?.max_agents).toBe(3);
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const error = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { max_agents: 2 }, version },
      409,
    );
    expect(error.error.code).toBe("invalid_file");
  });

  test("one that takes away a profile a workflow needs is invalid, naming project and profile", async () => {
    await start(CONFIG, true);
    await gatewayNeedsBuilder();
    const path = join(configDir, "config.toml");
    const withBuilder = await configText();
    expect(withBuilder).toContain("[agents.builder]");
    await writeFile(path, withBuilder.replace(/\[agents\.builder\]\n(?:(?!\[)[^\n]*\n)*/, ""));
    await waitFor(() => (settings?.problems().length ?? 0) > 0, "the problem");
    expect(settings?.problems()).toEqual([
      { path, message: "project gateway: unknown agent profile builder" },
    ]);
    const health = await get<{ problems: { invalid_files: { path: string; message: string }[] } }>(
      "/v1/health",
    );
    expect(health.problems.invalid_files).toContainEqual(
      expect.objectContaining({ path, message: "project gateway: unknown agent profile builder" }),
    );
    // The settings in use stay, and the views are told the file is invalid, not the edit.
    expect(Object.keys(store?.global?.agents ?? {})).toContain("builder");
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const error = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { max_agents: 2 }, version },
      409,
    );
    expect(error.error.code).toBe("invalid_file");
    // Put back, the file is valid again.
    await writeFile(path, withBuilder.replace("max_agents = 3", "max_agents = 4"));
    await waitFor(() => store?.global?.max_agents === 4, "the fixed file");
    expect(settings?.problems()).toEqual([]);
  });
});

describe("hand edits of a linked config.toml", () => {
  test("an edit of the file the link names is applied and committed as manual", async () => {
    const dotfiles = await mkdtemp(join(tmpdir(), "board-dotfiles-"));
    try {
      const target = join(dotfiles, "herdr-board.toml");
      await writeFile(target, CONFIG);
      await symlink(target, join(configDir, "config.toml"));
      await start(null, true, 20);
      // Written in place, then by temporary file and rename, as editors do.
      await writeFile(target, CONFIG.replace("max_agents = 3", "max_agents = 6"));
      await waitFor(() => store?.global?.max_agents === 6, "the edit in place");
      expect(await lastCommit()).toContain("config/config.toml: manual");
      await writeFile(
        join(dotfiles, "new.toml"),
        CONFIG.replace("max_agents = 3", "max_agents = 8"),
      );
      await rename(join(dotfiles, "new.toml"), target);
      await waitFor(() => store?.global?.max_agents === 8, "the edit by rename");
      // An invalid one is reported, as for a regular file.
      await writeFile(target, `${CONFIG}max_agents = 0\n`);
      await waitFor(() => (settings?.problems().length ?? 0) > 0, "the problem");
      expect(store?.global?.max_agents).toBe(8);
      // Nothing was written beside the person's file.
      expect((await readdir(dotfiles)).sort()).toEqual(["herdr-board.toml"]);
    } finally {
      await rm(dotfiles, { recursive: true, force: true });
    }
  });
});

describe("a node removed by hand while a project clones to it", () => {
  test("its entry is unused, and /v1/health names it until it is removed", async () => {
    const withNode = `${CONFIG}\n[nodes.gpu-box]\nroles = ["worker"]\n`;
    await start(withNode, true);
    await patch("/v1/projects/dash", { nodes: { "gpu-box": { clone: "~/src/dash" } } });
    type Health = {
      status: string;
      problems: { invalid_files: { path: string; field?: string; message: string }[] };
    };
    expect((await get<Health>("/v1/health")).problems.invalid_files).toEqual([]);
    await writeFile(join(configDir, "config.toml"), CONFIG);
    await waitFor(() => store?.global?.nodes?.["gpu-box"] === undefined, "the hand edit");
    const health = await get<Health>("/v1/health");
    expect(health.status).toBe("degraded");
    expect(health.problems.invalid_files).toEqual([
      {
        path: "projects/dash/project.toml",
        field: "nodes.gpu-box",
        message:
          "node gpu-box isn't in config.toml, so this entry is unused; remove it from the project's settings, or add [nodes.gpu-box] to config.toml again",
      },
    ]);
    // The rest of the project's settings stay in use.
    expect(store?.project("dash")?.nodes?.["gpu-box"]).toEqual({ clone: "~/src/dash" });
    await patch("/v1/projects/dash", { nodes: { "gpu-box": null } });
    expect((await get<Health>("/v1/health")).problems.invalid_files).toEqual([]);
  });
});

describe("writing config.toml", () => {
  test("a symbolic link stays a link: the file it names is written, keeping its mode", async () => {
    const dotfiles = await mkdtemp(join(tmpdir(), "board-dotfiles-"));
    try {
      const target = join(dotfiles, "herdr-board.toml");
      await writeFile(target, CONFIG);
      await chmod(target, 0o600);
      await symlink(target, join(configDir, "config.toml"));
      await start(null);
      const { version } = await get<GlobalSettingsWrite>("/v1/settings");
      await patch<GlobalSettingsWrite>("/v1/settings", { patch: { max_agents: 5 }, version });
      expect((await lstat(join(configDir, "config.toml"))).isSymbolicLink()).toBe(true);
      expect(await readFile(target, "utf8")).toContain("max_agents = 5 # three at once");
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect((await readdir(dotfiles)).sort()).toEqual(["herdr-board.toml"]);
    } finally {
      await rm(dotfiles, { recursive: true, force: true });
    }
  });

  test("a regular file keeps its mode", async () => {
    await writeFile(join(configDir, "config.toml"), CONFIG);
    await chmod(join(configDir, "config.toml"), 0o640);
    await start(null);
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    await patch<GlobalSettingsWrite>("/v1/settings", { patch: { max_agents: 5 }, version });
    expect((await stat(join(configDir, "config.toml"))).mode & 0o777).toBe(0o640);
  });

  test("start-up removes the temporary files a write cut short left", async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, ".config.toml.0a1b2c3d4e5f.board-tmp"), "max_agents =");
    await writeFile(join(configDir, "notes.txt"), "mine");
    await start();
    expect((await readdir(configDir)).sort()).toEqual(["config.toml", "notes.txt"]);
  });
});

describe("project settings", () => {
  test("a node the patch names that config.toml doesn't declare is a warning, not an error", async () => {
    await start();
    const { version } = await get<ProjectSettingsView>("/v1/projects/dash");
    const result = await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { default_node: "server", nodes: { "gpu-box": { clone: "/srv/dash" } } },
      version,
    });
    expect(result.project.default_node).toBe("server");
    expect(result.warnings.map((w) => w.field)).toEqual(["default_node", "nodes.gpu-box"]);
    expect(result.warnings[0]?.message).toContain("node server isn't declared in config.toml");
    const declared = await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { default_node: "self" },
      version: result.version,
    });
    expect(declared.warnings).toEqual([]);
  });

  test("GET /v1/projects/:slug answers the file's version and the effective settings", async () => {
    await start();
    const view = await get<ProjectSettingsView>("/v1/projects/dash");
    const text = await readFile(join(dataDir, "projects/dash/project.toml"), "utf8");
    expect(view.project).toMatchObject({ slug: "dash", name: "Dashboard" });
    expect(view.file).toBe(join(dataDir, "projects/dash/project.toml"));
    expect(view.version).toBe(settingsVersion(text) as string);
    expect(view.effective).toMatchObject({ max_agents: 3, keep_worktrees: "7d" });
    expect(view.sources).toMatchObject({
      max_agents: "global",
      name: "project",
      max_reviewers: "builtin",
    });
    expect(view.lines).toEqual({ name: 1, key_prefix: 2, repo: 3 });
  });

  test("PATCH keeps comments, checks the version and answers the changes", async () => {
    await start();
    const path = join(dataDir, "projects/dash/project.toml");
    await writeFile(
      path,
      `# Dash\n${await readFile(path, "utf8")}\n# limits\n[review]\nhuman = "never" # hm\n`,
    );
    const { version } = await get<ProjectSettingsView>("/v1/projects/dash");
    const result = await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { max_agents: 2, review: { human: "always" } },
      version,
    });
    expect(result.changes).toEqual([
      { setting: "review.human", from: "never", to: "always", takes_effect: "now" },
      { setting: "max_agents", from: null, to: 2, takes_effect: "now" },
    ]);
    const text = await readFile(path, "utf8");
    expect(text).toStartWith("# Dash\n");
    expect(text).toContain('# limits\n[review]\nhuman = "always" # hm\n');
    // The hand edit before it, then the person's write.
    expect(await lastCommit()).toContain("projects/dash/project.toml: manual, human");
    const stale = await patch<ErrorBody>(
      "/v1/projects/dash",
      { patch: { max_agents: 4 }, version },
      409,
    );
    expect(stale.error.code).toBe("settings_conflict");
    expect(stale.error.details?.version).toBe(result.version);
    const dry = await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { name: "Dash board" },
      version: result.version,
      dry_run: true,
    });
    expect(dry.diff).toContain('-name = "Dashboard"\n+name = "Dash board"\n');
    expect(dry.project.name).toBe("Dash board");
    expect(await readFile(path, "utf8")).toBe(text);
    // Nothing was written, so the version is still the file's.
    expect(dry.version).toBe(result.version);
    await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { name: "Dash board" },
      version: dry.version,
    });
  });

  test("the bare merge patch can't confirm: an elevated change needs { patch, confirm }", async () => {
    await start();
    const bare = await patch<ErrorBody>(
      "/v1/projects/dash",
      { agents: { reviewer: { argv: ["claude"] } } },
      409,
    );
    expect(bare.error).toMatchObject({
      code: "confirmation_required",
      details: { settings: ["agents.reviewer.sandbox"] },
    });
    // The form a client sends instead, as the views do; the version may be left out.
    const confirmed = await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { agents: { reviewer: { argv: ["claude"] } } },
      confirm: bare.error.details?.settings,
    });
    expect(confirmed.project.agents?.reviewer).toEqual({ argv: ["claude"] });
  });

  test("a hand-edited key_prefix makes project.toml invalid; the project keeps its settings", async () => {
    await start();
    const path = join(dataDir, "projects/dash/project.toml");
    await writeFile(path, (await readFile(path, "utf8")).replace('"DASH"', '"DB"'));
    await waitFor(
      () => (store?.problemsWith("projects/dash/project.toml") ?? []).length > 0,
      "the problem",
    );
    expect(store?.problemsWith("projects/dash/project.toml")[0]?.message).toContain(
      "key_prefix can't change",
    );
    expect(store?.project("dash")?.key_prefix).toBe("DASH");
  });
});

describe("permission sets (§7.12, §12.5)", () => {
  const registries = {
    description: "Install dependencies",
    network: ["registry.npmjs.org"],
    write: ["~/.bun/install/cache"],
  };
  const mail = { description: "Send mail", skills: ["mail"], secrets: ["team-mail"] };

  /** Adds `registries` and `mail` to config.toml, confirmed; answers the new version. */
  async function addSets(): Promise<string | null> {
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const written = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { permissions: { registries, mail } },
      version,
      confirm: ["permissions.registries", "permissions.mail"],
    });
    return written.version;
  }

  test("any change to a set needs confirmation, and is written to config.toml", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const refused = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { permissions: { registries } }, version },
      409,
    );
    expect(refused.error).toMatchObject({
      code: "confirmation_required",
      details: { settings: ["permissions.registries"] },
    });
    const written = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { permissions: { registries } },
      version,
      confirm: ["permissions.registries"],
    });
    expect(written.settings.permissions).toEqual({ registries });
    expect(written.changes.map((c) => [c.setting, c.takes_effect])).toEqual([
      ["permissions.registries", "new_runs"],
    ]);
    expect(await configText()).toContain("[permissions.registries]");
    // A set merges like any table: what the patch leaves out stays, null removes it.
    const replaced = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { permissions: { registries: { network: ["crates.io"], write: null } } },
      version: written.version,
      confirm: ["permissions.registries"],
    });
    expect(replaced.settings.permissions).toEqual({
      registries: { description: "Install dependencies", network: ["crates.io"] },
    });
    // Changing default is elevated too.
    const changedDefault = await patch<ErrorBody>(
      "/v1/settings",
      {
        patch: { permissions: { default: { network: ["a.example"] } } },
        version: replaced.version,
      },
      409,
    );
    expect(changedDefault.error.details?.settings).toEqual(["permissions.default"]);
  });

  test("a set that opens what §7.12 keeps closed, or readonly, is refused", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const ssh = await patch<ErrorBody>(
      "/v1/settings",
      {
        patch: { permissions: { keys: { read: ["~/.ssh"] } } },
        version,
        confirm: ["permissions.keys"],
      },
      400,
    );
    expect(ssh.error.code).toBe("invalid_settings");
    expect(JSON.stringify(ssh.error.details)).toContain("~/.ssh is ~/.ssh");
    const readonly = await patch<ErrorBody>(
      "/v1/settings",
      { patch: { permissions: { readonly: {} } }, version, confirm: ["permissions.readonly"] },
      400,
    );
    expect(JSON.stringify(readonly.error.details)).toContain("readonly is built in");
  });

  test("a project's pre-approval needs confirmation, and only defined sets", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const defined = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { permissions: { registries, mail } },
      version,
      confirm: ["permissions.registries", "permissions.mail"],
    });
    // The default profiles have no sandbox: once a set exists, the write says the project runs unsandboxed.
    expect(defined.warnings.map((w) => w.message)).toContainEqual(
      expect.stringContaining("project dash runs unsandboxed: implementer (implementation)"),
    );
    // The project's settings carry the mark the views show.
    const { marks } = await get<ProjectSettingsView>("/v1/projects/dash");
    expect(marks).toContainEqual(expect.stringContaining("runs unsandboxed: implementer"));
    const bare = await patch<ErrorBody>(
      "/v1/projects/dash",
      { permissions: { approved: ["registries"] } },
      409,
    );
    expect(bare.error).toMatchObject({
      code: "confirmation_required",
      details: { settings: ["permissions.approved"] },
    });
    const approved = await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { permissions: { approved: ["registries"] } },
      confirm: ["permissions.approved"],
    });
    expect(approved.project.permissions).toEqual({ approved: ["registries"] });
    // A project write says only what it introduces, not that warning again.
    expect(approved.warnings.map((w) => w.message)).not.toContainEqual(
      expect.stringContaining("runs unsandboxed"),
    );
    const later = await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { name: "Dash board" },
    });
    expect(later.warnings.map((w) => w.message)).not.toContainEqual(
      expect.stringContaining("runs unsandboxed"),
    );
    const unknown = await patch<ErrorBody>(
      "/v1/projects/dash",
      { patch: { permissions: { approved: ["gpu"] } }, confirm: ["permissions.approved"] },
      400,
    );
    expect(unknown.error.code).toBe("invalid_settings");
    expect(JSON.stringify(unknown.error.details)).toContain("unknown permission set gpu");
  });

  test("an unsandboxed project can't pre-approve a set with skills or secrets; a sandboxed one can", async () => {
    await start();
    let version = await addSets();
    const refused = await patch<ErrorBody>(
      "/v1/projects/dash",
      { patch: { permissions: { approved: ["mail"] } }, confirm: ["permissions.approved"] },
      400,
    );
    expect(JSON.stringify(refused.error.details)).toContain(
      "mail has skills, secrets, which mean nothing without a sandbox",
    );
    const omac = { argv: ["claude"], sandbox: "omac", task: "send" };
    ({ version } = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { agents: { implementer: omac, reviewer: omac, planner: omac, chat: omac } },
      version,
      confirm: ["agents.implementer.sandbox"],
    }));
    const approved = await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { permissions: { approved: ["mail"] } },
      confirm: ["permissions.approved"],
    });
    expect(approved.project.permissions?.approved).toEqual(["mail"]);
    // omac has no rule for a secret of the run's own (§7.12): said here, refused at a start.
    expect(approved.warnings.map((w) => w.message)).toEqual([
      expect.stringContaining("a run granted this set can't start under omac: mail: secrets"),
    ]);
    // Taking a profile's sandbox away now would make the pre-approval invalid.
    const unsandbox = await patch<ErrorBody>(
      "/v1/settings",
      {
        patch: { agents: { reviewer: { argv: ["claude"] } } },
        version,
        confirm: ["agents.reviewer.sandbox"],
      },
      400,
    );
    expect(unsandbox.error.code).toBe("invalid_settings");
    expect(JSON.stringify(unsandbox.error.details)).toContain("reviewer (review)");
  });

  test("a workflow that would leave a pre-approving project unsandboxed is refused", async () => {
    await start();
    let version = await addSets();
    const omac = { argv: ["claude"], sandbox: "omac", task: "send" };
    ({ version } = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: {
        agents: {
          implementer: omac,
          reviewer: omac,
          planner: omac,
          chat: omac,
          fast: { argv: ["claude"] },
        },
      },
      version,
      confirm: ["agents.implementer.sandbox", "agents.fast.sandbox"],
    }));
    await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { permissions: { approved: ["mail"] } },
      confirm: ["permissions.approved"],
    });
    const before = store?.project("dash")?.workflow;
    const workflow = structuredClone(before);
    if (!workflow) throw new Error("no workflow");
    const active = workflow.states.findIndex((s) => s.category === "active");
    workflow.states[active] = {
      ...workflow.states[active],
      on_enter: [{ effect: "dispatch", profile: "fast" }],
    } as (typeof workflow.states)[number];
    const refused = await call<ErrorBody>("PUT", "/v1/projects/dash/workflow", { workflow }, 400);
    expect(refused.error.code).toBe("invalid_workflow");
    expect(JSON.stringify(refused.error.details)).toContain(
      "mail has skills, secrets, which mean nothing without a sandbox",
    );
    expect(JSON.stringify(refused.error.details)).toContain("fast (implementation)");
    // Nothing was written: the project keeps its workflow and stays loaded.
    expect(store?.project("dash")?.workflow).toEqual(before);
    expect(await Bun.file(join(dataDir, "projects/dash/workflow.toml")).exists()).toBe(false);
    const health = await get<{ status: string }>("/v1/health");
    expect(health.status).not.toBe("degraded");
  });

  test("a set a project pre-approves can't be removed from config.toml", async () => {
    await start();
    const version = await addSets();
    await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { permissions: { approved: ["registries"] } },
      confirm: ["permissions.approved"],
    });
    const refused = await patch<ErrorBody>(
      "/v1/settings",
      {
        patch: { permissions: { registries: null } },
        version,
        confirm: ["permissions.registries"],
      },
      400,
    );
    expect(refused.error.code).toBe("invalid_settings");
    expect(JSON.stringify(refused.error.details)).toContain(
      "project dash: permissions.approved.0: unknown permission set registries",
    );
  });

  test("GET /v1/permissions lists the sets with the projects that pre-approve them; not for run tokens", async () => {
    await start();
    await addSets();
    await patch<ProjectSettingsWriteView>("/v1/projects/dash", {
      patch: { permissions: { approved: ["registries"] } },
      confirm: ["permissions.approved"],
    });
    const { sets } = await get<{ sets: { name: string; approved_by: string[] }[] }>(
      "/v1/permissions",
    );
    expect(sets.map((s) => [s.name, s.approved_by])).toEqual([
      ["default", []],
      ["readonly", []],
      ["mail", []],
      ["registries", ["dash"]],
    ]);
    const refused = await call<ErrorBody>("GET", "/v1/permissions", undefined, 403, RUN_TOKEN);
    expect(refused.error.code).toBe("run_token_refused");
  });
});

describe("the account pool (§7.11, §12.5)", () => {
  const account = { provider: "anthropic", kind: "subscription", harness: "claude" };
  const tier = { anthropic: { model: "claude-sonnet-5-5" } };
  const mark = (name: string) => ({
    account: name,
    until: "2999-01-01T00:00:00.000Z",
    reason: "session" as const,
    at: "2026-12-18T12:00:00.000Z",
  });

  test("accounts, [pool] and [tiers] are edited; a removed account's mark goes, others' stay", async () => {
    await start();
    let { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const added = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: {
        accounts: {
          company: { ...account, env: { CLAUDE_CONFIG_DIR: "~/.claude-company", OTHER: "1" } },
          personal: account,
        },
        pool: { order: ["company", "personal"] },
        tiers: { light: tier, standard: tier, strong: tier },
      },
      version,
    });
    version = added.version;
    expect(store?.global?.pool?.order).toEqual(["company", "personal"]);
    expect(added.changes.map((c) => c.takes_effect)).not.toContain("restart");

    const now = new Date("2026-12-18T12:00:00Z");
    await store?.accounts.mark(mark("company"), now);
    await store?.accounts.mark(mark("personal"), now);

    // One variable of env goes, the other stays.
    ({ version } = await patch<GlobalSettingsWrite>("/v1/settings", {
      patch: { accounts: { company: { env: { OTHER: null } } } },
      version,
    }));
    expect(store?.global?.accounts?.company?.env).toEqual({
      CLAUDE_CONFIG_DIR: "~/.claude-company",
    });
    expect(store?.accounts.marks(now).map((m) => m.account)).toEqual(["company", "personal"]);

    await patch("/v1/settings", {
      patch: { accounts: { personal: null }, pool: { order: ["company"] } },
      version,
    });
    expect(store?.accounts.marks(now).map((m) => m.account)).toEqual(["company"]);
  });

  test("the mark of an account removed while the engine was stopped goes at the start; a held start leaves it until `writeCopy`", async () => {
    await start();
    if (!store) throw new Error("no store");
    const now = new Date("2026-12-18T12:00:00Z");
    const marks = () => store?.accounts.marks(now).map((m) => m.account);
    const running = store.global ?? {};
    const reopen = async (holdCopy: boolean) => {
      await settings?.close();
      if (!store) throw new Error("no store");
      await store.accounts.mark(mark("gone"), now);
      const topology = Topology.fromConfig(running);
      settings = await GlobalSettings.open({
        configDir,
        store,
        topology,
        running,
        watch: false,
        holdCopy,
      });
    };

    await reopen(false);
    expect(marks()).toEqual([]);

    await reopen(true);
    expect(marks()).toEqual(["gone"]);
    await settings?.writeCopy();
    expect(marks()).toEqual([]);
  });

  test("an order that leaves an account out is refused on its field", async () => {
    await start();
    const { version } = await get<GlobalSettingsWrite>("/v1/settings");
    const refused = await patch<{ error: { details: { problems: { field: string }[] } } }>(
      "/v1/settings",
      {
        patch: {
          accounts: { company: account, personal: account },
          pool: { order: ["company"] },
          tiers: { light: tier, standard: tier, strong: tier },
        },
        version,
      },
      400,
    );
    expect(JSON.stringify(refused)).toContain("pool.order");
    expect(await configText()).toBe(CONFIG);
  });
});
