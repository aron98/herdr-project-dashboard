/**
 * Runs in omac held to their granted sets (§7.12): the dispatcher with the
 * fake runtime, whose nodes run the engine's commands with the real `sh` and
 * git in a temporary home folder, so the profile, its removal and what the
 * run may write are the real files.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentProfile, GlobalConfig, OmacProfile, Project, Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Dispatcher } from "../dispatch/dispatcher.ts";
import { NodesService, READINESS_CHECK } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { OMAC_CHECK } from "./omac.ts";
import { parseProfileFacts } from "./run-files.ts";

const NOW = new Date("2026-12-23T12:00:00Z");
const READY =
  "omac_herdr_path=/bin/omac-herdr\nomac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nboard_bridge=yes\n";
const omac: AgentProfile = { argv: ["claude"], task: "send", sandbox: "omac" };
const plain: AgentProfile = { argv: ["claude"], task: "argv", sandbox: "none" };
const SANDBOXED = { implementer: omac, reviewer: omac, planner: omac };

let root: string;
let home: string;
let store: Store;
let runtime: FakeRuntime;
let ready: string;
let errors: unknown[];
let dispatcher: Dispatcher;

const env = () => ({
  PATH: process.env.PATH ?? "",
  HOME: home,
  TMPDIR: join(root, "tmp"),
  GIT_AUTHOR_NAME: "Dev",
  GIT_AUTHOR_EMAIL: "dev@example.com",
  GIT_COMMITTER_NAME: "Dev",
  GIT_COMMITTER_EMAIL: "dev@example.com",
});

async function sh(argv: string[]) {
  const proc = Bun.spawn(argv, { env: env(), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function git(...args: string[]): Promise<string> {
  const result = await sh(["git", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const omacDir = () => join(home, ".config/omac");
const profiles = async () => {
  const folder = join(omacDir(), "sandbox-profiles");
  return existsSync(folder) ? (await readdir(folder)).sort() : [];
};
const profileOf = async (run: Run): Promise<OmacProfile> =>
  JSON.parse(await readFile(join(omacDir(), `sandbox-profiles/board-${run.id}.json`), "utf8"));
const register = (...names: string[]) =>
  writeFile(
    join(omacDir(), "sidecar.json"),
    JSON.stringify({ version: 2, registered: names.map((name) => ({ name, harness: "x" })) }),
  );

beforeEach(async () => {
  root = await realpath(await tempDir());
  home = join(root, "home");
  ready = READY;
  errors = [];
  await mkdir(omacDir(), { recursive: true });
  await mkdir(join(root, "tmp"));
  await register("board-bridge");
  // The remote.
  const origin = join(root, "origin");
  await git("init", "-q", "-b", "main", origin);
  await writeFile(join(origin, "a.txt"), "one\n");
  await git("-C", origin, "add", ".");
  await git("-C", origin, "commit", "-q", "-m", "First");
  await mkdir(join(root, "config"));
});
afterEach(async () => {
  await store?.close();
  await removeDir(root);
});

async function open(
  options: { status?: string; asks?: string[]; approved?: string[]; global?: GlobalConfig } = {},
): Promise<void> {
  const data = join(root, "data");
  await mkdir(join(data, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(data, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "${join(root, "origin")}"\nbase_branch = "main"\n` +
      (options.approved ? `[permissions]\napproved = ${JSON.stringify(options.approved)}\n` : ""),
  );
  await writeFile(
    join(data, "projects/dash/tickets/DASH-1.md"),
    `---\nkey: DASH-1\ntype: task\ntitle: One\nstatus: ${options.status ?? "refined"}\n` +
      (options.asks ? `permissions: ${JSON.stringify(options.asks)}\n` : "") +
      "created: 2026-12-20T10:00:00Z\nupdated: 2026-12-20T10:00:00Z\n---\nDo it.\n",
  );
  const global: GlobalConfig = { agents: SANDBOXED, ...options.global };
  store = await Store.open({ dataDir: data, global, watch: false });
  const topology = Topology.fromConfig(global);
  runtime = new FakeRuntime({ topology })
    .onExec((_node, argv) => {
      if (argv[3] === OMAC_CHECK) return { stdout: ready };
      if (argv[3] === READINESS_CHECK) return {};
      return sh(argv);
    })
    .program("omac-herdr", { start: (agent) => void agent.status("idle") })
    .program("claude", {});
  dispatcher = new Dispatcher({
    store,
    runtime,
    nodes: new NodesService(topology, runtime, { now: () => NOW }),
    configDir: join(root, "config"),
    engineUrl: "http://127.0.0.1:7317",
    now: () => NOW,
    onError: (error) => errors.push(error),
    delivery: { timeoutMs: 200 },
  });
}

/** The started run, as the store has it. */
async function started(): Promise<Run> {
  const [result] = await dispatcher.pass();
  if (!result?.started) throw new Error(`not started: ${JSON.stringify(result)} ${errors}`);
  await result.delivered;
  return store.run(result.run.id) as Run;
}

/** Why the only run didn't start; no agent was started, and nothing of it stays. */
async function refused(): Promise<string> {
  const [result] = await dispatcher.pass();
  expect(result?.started).toBe(false);
  expect(runtime.callsOf("start")).toEqual([]);
  await dispatcher.pass();
  expect(await profiles()).toEqual([]);
  expect(await readdir(join(root, "tmp"))).toEqual([]);
  return store.run(result?.run.id as string)?.error ?? "";
}

const end = (run: Run) =>
  store.updateRun(run.id, (r) => ({ ...r, state: "cancelled", ended_at: NOW.toISOString() }));

describe("a run's sandbox matches its granted set", () => {
  test("default: a profile of its own, passed to omac-herdr, gone when the run ends", async () => {
    await open();
    const run = await started();
    expect(run.permissions).toMatchObject({ sets: ["default"], enforced: true });
    const start = runtime.callsOf("start")[0];
    expect(start?.argv.slice(-2)).toEqual(["--sandbox-profile", `board-${run.id}`]);
    const profile = await profileOf(run);
    const worktree = run.worktree as string;
    const admin = await git("-C", worktree, "rev-parse", "--absolute-git-dir");
    const common = admin.replace(/\/worktrees\/[^/]+$/, "");
    expect(profile.workdir.access).toBe("none");
    expect(profile.filesystem.allow).toEqual([
      worktree,
      `${common}/objects`,
      `${common}/refs/heads/board`,
      `${common}/logs/refs/heads/board`,
      admin,
    ]);
    // omac skips a path that isn't there, so each one is.
    for (const path of [...profile.filesystem.read, ...profile.filesystem.allow]) {
      expect(existsSync(path)).toBe(true);
    }
    expect(profile.network.allow_domain).toEqual(["api.anthropic.com", "platform.claude.com"]);
    const file = join(omacDir(), `sandbox-profiles/board-${run.id}.json`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    // The person's own profiles stay; the run's goes.
    await writeFile(join(omacDir(), "sandbox-profiles/default.json"), "{}");
    await end(run);
    await dispatcher.pass();
    expect(await profiles()).toEqual(["default.json"]);
    expect(store.run(run.id)?.sandbox_profile).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test("a pre-approved set adds its folder and host to that run's profile only", async () => {
    await mkdir(join(home, ".cache/pkg"), { recursive: true });
    const permissions = {
      registries: { network: ["registry.example.com"], write: ["~/.cache/pkg"] },
    };
    await open({ asks: ["registries"], approved: ["registries"], global: { permissions } });
    const run = await started();
    expect(run.permissions).toMatchObject({ sets: ["default", "registries"], enforced: true });
    const profile = await profileOf(run);
    expect(profile.filesystem.allow).toContain(join(home, ".cache/pkg"));
    expect(profile.network.allow_domain).toContain("registry.example.com");
  });

  test("a planning run writes only in its scratch folder, which goes when it ends", async () => {
    await open({ status: "backlog" });
    const result = await dispatcher.plan(store.project("dash") as never, "Add a health page");
    if (!result.started) throw new Error("not started");
    const run = store.run(result.run.id) as Run;
    const scratch = join(root, "tmp", `board-${run.id}`);
    expect(run.scratch).toBe(scratch);
    expect(runtime.callsOf("start")[0]?.options.env?.TMPDIR).toBe(scratch);
    expect((await stat(scratch)).mode & 0o777).toBe(0o700);
    const profile = await profileOf(run);
    expect(profile.filesystem.allow).toEqual([scratch]);
    expect(profile.filesystem.read).toContain(run.worktree as string);
    await writeFile(join(scratch, "draft.json"), "{}");
    await end(run);
    await dispatcher.pass();
    expect(existsSync(scratch)).toBe(false);
    expect(await profiles()).toEqual([]);
  });

  test("a sandboxless planning run has the scratch folder too, and no profile", async () => {
    await open({ status: "backlog", global: { agents: { planner: plain } } });
    const result = await dispatcher.plan(store.project("dash") as never, "Add a health page");
    const run = store.run(result.run.id) as Run;
    expect(run).toMatchObject({ permissions: { sets: ["readonly"], enforced: false } });
    expect(existsSync(run.scratch as string)).toBe(true);
    expect(run.sandbox_profile).toBeUndefined();
    expect(await profiles()).toEqual([]);
  });
});

describe("a set that can't be applied stops the run", () => {
  const withSet = (set: object, more: GlobalConfig = {}) =>
    open({
      asks: ["extra"],
      approved: ["extra"],
      global: { permissions: { extra: set }, ...more },
    });

  test("a folder that isn't there", async () => {
    await withSet({ write: ["~/.cache/none"] });
    expect(await refused()).toContain("extra: write ~/.cache/none isn't there");
  });

  test("a folder that is a link to a closed one", async () => {
    await mkdir(join(home, ".ssh"));
    await symlink(join(home, ".ssh"), join(home, "keys"));
    await withSet({ read: ["~/keys"] });
    expect(await refused()).toContain("extra: read ~/keys leads to");
  });

  test("a host with a port, which omac can't hold it to", async () => {
    await withSet({ network: ["db.example.com:5432"] });
    expect(await refused()).toContain("extra: network db.example.com:5432");
  });

  test("a skill that isn't registered, and one registered that wasn't granted", async () => {
    await register("board-bridge", "chat");
    await withSet({ skills: ["mail"] });
    const why = await refused();
    expect(why).toContain("the skill mail isn't registered");
    expect(why).toContain("also give the run the skill chat");
  });

  test("a list of skills that can't be read", async () => {
    await writeFile(join(omacDir(), "sidecar.json"), "{ not json");
    await open();
    expect(await refused()).toContain("registered skills can't be read");
  });

  test("an omac-herdr that can't take the profile", async () => {
    ready = READY.replace("sandbox_profile=yes", "sandbox_profile=no");
    await open();
    expect(await refused()).toContain("has no start --sandbox-profile");
  });

  test("a profile that can't be written", async () => {
    await writeFile(join(omacDir(), "sandbox-profiles"), "a file in the way");
    await open();
    const [result] = await dispatcher.pass();
    expect(result?.started).toBe(false);
    expect(runtime.callsOf("start")).toEqual([]);
    expect(store.run(result?.run.id as string)?.error).toContain("couldn't write the run's omac");
  });
});

describe("without a sandbox (§7.12)", () => {
  test("an elevated set never starts; a pre-approved one runs unenforced", async () => {
    const permissions = { extra: { network: ["registry.example.com"] } };
    const agents = { ...SANDBOXED, implementer: plain };
    await open({ asks: ["extra"], global: { permissions, agents } });
    expect(await dispatcher.pass()).toEqual([]);
    expect(runtime.callsOf("start")).toEqual([]);
    await store.close();
    await open({ asks: ["extra"], approved: ["extra"], global: { permissions, agents } });
    const run = await started();
    expect(run.permissions).toMatchObject({ sets: ["default", "extra"], enforced: false });
    expect(runtime.callsOf("start")[0]?.argv[0]).toBe("claude");
    expect(await profiles()).toEqual([]);
  });

  test("an ended run whose files can't be removed keeps them on its record, to try again", async () => {
    await open();
    const run = await started();
    const file = join(omacDir(), "sandbox-profiles");
    await sh(["chmod", "500", file]);
    await end(run);
    await dispatcher.pass();
    await sh(["chmod", "700", file]);
    if (process.getuid?.() === 0) return; // root removes it all the same
    expect(store.run(run.id)?.sandbox_profile).toBe(`board-${run.id}`);
    expect(errors.join("\n")).toContain("removing what run");
  });
});

test("a project that shares a node with another's unsandboxed agents is marked, and warned about", async () => {
  await mkdir(join(root, "data/projects/site"), { recursive: true });
  await writeFile(
    join(root, "data/projects/site/project.toml"),
    `name = "Site"\nkey_prefix = "SITE"\nrepo = "${join(root, "origin")}"\n` +
      '[agents.implementer]\nargv = ["claude"]\nsandbox = "none"\n',
  );
  await open({ global: { permissions: { extra: { network: ["registry.example.com"] } } } });
  const mark = "shares self with site: implementer (implementation) runs there without a sandbox";
  expect(store.permissionMarks(store.project("dash") as Project)).toEqual([mark]);
  expect(store.permissionWarnings().map((w) => w.message)).toContainEqual(
    expect.stringContaining("node self is shared by dash"),
  );
  expect(store.permissionMarks(store.project("site") as Project)).toEqual([
    expect.stringContaining("runs unsandboxed: implementer (implementation)"),
  ]);
});

test("the facts of a node cut short are refused", () => {
  const whole =
    "home=/home/dev\nworktree=/w\ngit=/c/.git\nadmin=/c/.git/worktrees/w\npath=0 d /data\nend=yes\n";
  expect(parseProfileFacts(whole, ["/data"]).paths.get("/data")).toEqual({
    real: "/data",
    directory: true,
  });
  expect(() => parseProfileFacts(whole.replace("end=yes\n", ""), [])).toThrow("didn't finish");
  expect(() => parseProfileFacts(whole.replace("admin=/", "admin="), [])).toThrow("no admin");
});
