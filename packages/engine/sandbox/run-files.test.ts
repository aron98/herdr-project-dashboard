/**
 * Runs in omac held to their granted sets (§7.12): the dispatcher with the
 * fake runtime, whose nodes run the engine's commands with the real `sh` and
 * git in a temporary home folder, so the profile, its removal and what the
 * run may write are the real files.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentProfile, GlobalConfig, OmacProfile, Project, Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Dispatcher } from "../dispatch/dispatcher.ts";
import { submitRun } from "../dispatch/submit.ts";
import { NodesService, READINESS_CHECK } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir } from "../store/test-support.test-helpers.ts";
import { OMAC_CHECK } from "./omac.ts";
import { parseProfileFacts } from "./run-files.ts";

// Some tests start every kind of run with real shells: 3 to 5 s, more on a busy machine.
setDefaultTimeout(30_000);

const NOW = new Date("2026-12-23T12:00:00Z");
const READY =
  "omac_herdr_path=/bin/omac-herdr\nomac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes\n";
const omac: AgentProfile = { argv: ["claude"], task: "send", sandbox: "omac" };
const plain: AgentProfile = { argv: ["claude"], task: "argv", sandbox: "none" };
const SANDBOXED = { implementer: omac, reviewer: omac, planner: omac, chat: omac };
/** Without the folders of this machine's own agents, which a run may not have on its `PATH`. */
const PATH = [dirname(Bun.which("git") ?? "/usr/bin/git"), "/usr/bin", "/bin"].join(":");

let root: string;
let home: string;
let store: Store;
let runtime: FakeRuntime;
let ready: string;
let errors: unknown[];
let tmp: string;
let moreEnv: Record<string, string>;
let dispatcher: Dispatcher;
let clock: Date;

const env = (): Record<string, string> => ({
  PATH,
  HOME: home,
  TMPDIR: tmp,
  ...moreEnv,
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
  // Not in the user's own temporary folder: on macOS its path is too long for a scratch folder.
  root = await realpath(await mkdtemp("/tmp/run-files-"));
  home = join(root, "home");
  tmp = join(root, "tmp");
  moreEnv = {};
  clock = NOW;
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
    now: () => clock,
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
  store.updateRun(run.id, (r) => ({ ...r, state: "cancelled", ended_at: clock.toISOString() }));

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

/**
 * Runs `argv` in a run's worktree with what the run itself gets: the
 * environment its terminal was started with, as far as its sandbox profile
 * lets it through, and nothing of the engine's git identity.
 */
async function asRun(run: Run, argv: string[]) {
  const start = runtime.callsOf("start").find((c) => c.options.env?.BOARD_RUN === run.id);
  const passes = (await profileOf(run)).environment.allow_vars;
  const own = Object.entries({ TMPDIR: join(root, "tmp"), ...start?.options.env }).filter(
    ([key]) =>
      key === "TMPDIR" ||
      passes.some((v) => (v.endsWith("*") ? key.startsWith(v.slice(0, -1)) : key === v)),
  );
  const proc = Bun.spawn(argv, {
    cwd: run.worktree as string,
    env: { PATH: process.env.PATH ?? "", HOME: home, LC_ALL: "C", ...Object.fromEntries(own) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

describe("a run's git reads a config of its own", () => {
  const TOKEN = "s3cret-token";

  /** The person's git config: an identity from an included file, a token, an ignore list. */
  async function personsConfig() {
    await writeFile(join(home, "me.inc"), "[user]\n\tname = Pat Doe\n\temail = pat@example.com\n");
    await writeFile(
      join(home, ".gitconfig"),
      `[include]\n\tpath = me.inc\n[http "https://git.example.com"]\n\textraHeader = "Authorization: ${TOKEN}"\n` +
        "[core]\n\texcludesFile = ~/.ignored\n\tpager = less\n[commit]\n\tgpgSign = true\n",
    );
    await writeFile(join(home, ".ignored"), "*.junk\n");
  }

  /** Git fails on any of the person's files it opens, as it does on macOS when omac denies them. */
  async function closePersonsConfig() {
    await mkdir(join(home, ".config/git"), { recursive: true });
    for (const file of [".gitconfig", ".config/git/config"]) {
      await writeFile(join(home, file), "[not a config");
    }
  }

  test("status, diff, add and commit work without the person's own, as the person", async () => {
    await personsConfig();
    await open();
    const run = await started();
    await closePersonsConfig();
    expect((await sh(["git", "config", "--global", "user.name"])).code).not.toBe(0);

    const worktree = run.worktree as string;
    await writeFile(join(worktree, "a.txt"), "two\n");
    await writeFile(join(worktree, "b.junk"), "");
    const status = await asRun(run, ["git", "status", "--short"]);
    expect(status).toEqual({ stdout: " M a.txt\n", stderr: "", code: 0 });
    expect((await asRun(run, ["git", "diff"])).stdout).toContain("+two");
    expect(await asRun(run, ["git", "add", "-A"])).toMatchObject({ code: 0, stderr: "" });
    expect(await asRun(run, ["git", "commit", "-q", "-m", "Second"])).toMatchObject({ code: 0 });
    const log = await asRun(run, ["git", "log", "-1", "--format=%an <%ae>|%cn <%ce>", "--stat"]);
    expect(log.stdout).toContain("Pat Doe <pat@example.com>|Pat Doe <pat@example.com>");
    expect(log.stdout).not.toContain("b.junk");
  });

  test("it is outside what a run may write, holds no token, and goes with the run", async () => {
    await personsConfig();
    await open();
    const run = await started();
    const folder = join(home, `.herdr-board/runs/board-${run.id}`);
    expect(run.git_config).toBe(join(folder, "gitconfig"));
    const { read, allow } = (await profileOf(run)).filesystem;
    expect(read).toContain(folder);
    expect(allow.filter((path) => `${folder}/`.startsWith(`${path}/`))).toEqual([]);
    expect([...read, ...allow]).not.toContain(join(home, ".gitconfig"));
    const text = await readFile(run.git_config as string, "utf8");
    expect(text).not.toContain(TOKEN);
    expect(text.toLowerCase()).not.toMatch(/extraheader|gpgsign|pager|include/);
    await end(run);
    await dispatcher.pass();
    expect(existsSync(folder)).toBe(false);
    expect(store.run(run.id)?.git_config).toBeUndefined();
  });

  test("a clone's own excludesFile, which a run may have set, isn't copied", async () => {
    await open();
    const first = await started();
    await writeFile(join(home, "private"), TOKEN);
    await git("-C", first.clone as string, "config", "core.excludesFile", join(home, "private"));
    await end(first);
    const again = await dispatcher.restart(store.run(first.id) as Run);
    const run = store.run(again.run.id) as Run;
    expect(await readFile(join(run.git_config as string, "../ignore"), "utf8")).toBe("");
  });

  test("nor is one hidden behind a line break in a value of the clone's", async () => {
    await open();
    const first = await started();
    await writeFile(join(home, "private"), TOKEN);
    const clone = first.clone as string;
    const file = join(home, "private");
    await git("-C", clone, "config", "core.excludesFile", `x\nglobal\t${file}\nglobal\n${file}`);
    await git("-C", clone, "config", "user.name", "x\nglobal\tMallory");
    await end(first);
    const again = await dispatcher.restart(store.run(first.id) as Run);
    const run = store.run(again.run.id) as Run;
    expect(await readFile(join(run.git_config as string, "../ignore"), "utf8")).toBe("");
    expect(await readFile(run.git_config as string, "utf8")).not.toContain("Mallory");
  });

  test("a relative excludesFile, which git would look up in the worktree, isn't copied", async () => {
    await writeFile(join(home, ".gitconfig"), "[core]\n\texcludesFile = package.json\n");
    await open();
    const run = await started();
    expect(await readFile(join(run.git_config as string, "../ignore"), "utf8")).toBe("");
  });
});

/** Restarts an ended run; the new one, or why it didn't start. */
async function next(run: Run): Promise<{ run: Run; error: string }> {
  await end(run);
  clock = new Date(clock.getTime() + 60_000);
  const again = await dispatcher.restart(store.run(run.id) as Run);
  const now = store.run(again.run.id) as Run;
  return { run: now, error: now.error ?? "" };
}

describe("a run can't choose what the next one gets", () => {
  const registry = () =>
    JSON.stringify({
      version: 2,
      registered: [
        { name: "board-bridge", skill_dir: join(home, ".ssh") },
        { name: "board-bridge", skill_dir: home },
      ],
    });
  const starts = () => runtime.callsOf("start").length;

  test("by registering a skill in its worktree", async () => {
    await mkdir(join(home, ".ssh"));
    await open();
    const first = await started();
    const file = join(first.worktree as string, ".opencode/sidecar.json");
    await mkdir(join(file, ".."));
    await writeFile(file, registry());
    const second = await next(first);
    expect(second.error).toContain("the worktree registers skills with omac itself");
    expect(starts()).toBe(1);
    // A link, whatever it leads to, is no better; an empty list is nothing.
    await sh(["rm", file]);
    await symlink(join(home, "nowhere"), file);
    const third = await next(second.run);
    expect(third.error).toContain("the worktree registers skills");
    await sh(["rm", file]);
    await writeFile(file, '{"version":1,"registered":[]}');
    const fourth = await next(third.run);
    expect(fourth.error).toBe("");
    expect((await profileOf(fourth.run)).filesystem.read).not.toContain(join(home, ".ssh"));
  });

  test("by committing such a registry, for its review", async () => {
    await mkdir(join(home, ".ssh"));
    await open();
    const run = await started();
    const worktree = run.worktree as string;
    await mkdir(join(worktree, ".opencode"));
    await writeFile(join(worktree, ".opencode/sidecar.json"), registry());
    await git("-C", worktree, "add", ".");
    await git("-C", worktree, "commit", "-qm", "Second");
    await submitRun(store, runtime, run, "DASH-1", "Done", NOW);
    await store.updateRun(run.id, (r) => ({
      ...r,
      state: "submitted",
      ended_at: NOW.toISOString(),
    }));
    await dispatcher.pass();
    const review = store.runs().find((r) => r.kind === "review") as Run;
    expect(review.error).toContain("the worktree registers skills with omac itself");
    expect(starts()).toBe(1);
  });

  test("by turning the skill's folder in the agents' own into a link", async () => {
    const own = join(home, ".claude/skills/board-bridge");
    await mkdir(own, { recursive: true });
    await mkdir(join(home, "documents"));
    await writeFile(
      join(omacDir(), "sidecar.json"),
      JSON.stringify({ version: 2, registered: [{ name: "board-bridge", skill_dir: own }] }),
    );
    await open();
    const first = await started();
    await sh(["rmdir", own]);
    await symlink(join(home, "documents"), own);
    expect((await next(first)).error).toContain(`${own} is a link in a place runs can write`);
    expect(starts()).toBe(1);
  });

  test("by turning a folder it was granted into a link", async () => {
    const cache = join(home, ".cache/pkg");
    await mkdir(cache, { recursive: true });
    await mkdir(join(home, "documents"));
    const permissions = { registries: { write: ["~/.cache/pkg"] } };
    await open({ asks: ["registries"], approved: ["registries"], global: { permissions } });
    const first = await started();
    await sh(["rmdir", cache]);
    await symlink(join(home, "documents"), cache);
    expect((await next(first)).error).toContain(`${cache} is a link in a place runs can write`);
    expect(starts()).toBe(1);
  });

  test("with a line break in a name, which could pass for a finding of its own", async () => {
    const cache = join(home, ".cache/pkg");
    const odd = join(home, `odd\npath=0 d ${home}/documents\nplace=0 /srv/x`);
    await mkdir(odd, { recursive: true });
    await mkdir(join(home, ".cache"));
    await symlink(odd, cache);
    const permissions = { registries: { read: ["~/.cache/pkg"] } };
    await open({ asks: ["registries"], approved: ["registries"], global: { permissions } });
    expect(await refused()).toContain("read ~/.cache/pkg isn't there");
  });

  test("by turning a folder of the clone's git folder into a link", async () => {
    await open();
    let run = await started();
    await mkdir(join(home, "documents"));
    const common = join(run.clone as string, ".git");
    for (const name of ["objects/info", "logs/refs/heads/board"]) {
      const folder = join(common, name);
      await sh(["mv", folder, `${folder}.old`]);
      await symlink(join(home, "documents"), folder);
      const second = await next(run);
      expect(second.error).toContain(`${folder} is a link`);
      await sh(["rm", folder]);
      await sh(["mv", `${folder}.old`, folder]);
      run = second.run;
    }
    expect(starts()).toBe(1);
  });
});

/** Puts a link to `to` in place of a folder or file, as a run that may write it can. */
async function replaceByLink(path: string, to: string): Promise<void> {
  await sh(["rm", "-rf", path]);
  await mkdir(dirname(path), { recursive: true });
  await symlink(to, path);
}

/** A program at `path`; `text` is what it holds. */
async function install(path: string, text = "\x7fELF"): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, { mode: 0o755 });
}

describe("what omac opens for the harness is looked at before each start", () => {
  const opencode: AgentProfile = { ...omac, argv: ["opencode"], model: "anthropic/standard" };
  const agentsOf = (profile: AgentProfile) => ({
    implementer: profile,
    reviewer: profile,
    planner: profile,
    chat: profile,
  });
  const starts = () => runtime.callsOf("start").length;
  const documents = () => join(home, "documents");
  const FOLDERS: [string, AgentProfile, string, Record<string, string>][] = [
    ["claude", omac, "~/.claude", {}],
    ["claude", omac, "~/.local/share/claude", {}],
    ["claude", omac, "~/.claude-node", { CLAUDE_CONFIG_DIR: "~/.claude-node" }],
    ["opencode", opencode, "~/.config/opencode", {}],
    ["opencode", opencode, "~/.opencode", {}],
    ["opencode", opencode, "~/.local/share/opencode", {}],
    ["opencode", opencode, "~/.local/share/opentui", {}],
    ["opencode", opencode, "~/.local/state/opencode", {}],
    ["opencode", opencode, "~/data/opencode", { XDG_DATA_HOME: "~/data" }],
    ["opencode", opencode, "~/data/opentui", { XDG_DATA_HOME: "~/data" }],
  ];
  const under = (path: string) => path.replace(/^~/, home);
  const setting = (vars: Record<string, string>) =>
    Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, under(value)]));

  beforeEach(() => mkdir(documents()));

  /** Submits the implementer's run and lets its review start; the review's run. */
  async function review(implementer: Run): Promise<Run> {
    const worktree = implementer.worktree as string;
    await writeFile(join(worktree, "a.txt"), "two\n");
    await git("-C", worktree, "commit", "-qam", "Second");
    await submitRun(store, runtime, implementer, "DASH-1", "Done", clock);
    await store.updateRun(implementer.id, (r) => ({
      ...r,
      state: "submitted",
      ended_at: clock.toISOString(),
    }));
    await dispatcher.pass();
    return store.runs().find((r) => r.kind === "review") as Run;
  }

  /** Opens a project chat; its run. */
  async function chat(id = "c_000000000001"): Promise<Run> {
    const at = NOW.toISOString();
    const result = await dispatcher.chat(store.project("dash") as Project, {
      create: { id, project: "dash", title: "Status", created: at, updated: at } as never,
      messages: [],
    });
    return store.run(result.run.id) as Run;
  }

  for (const [name, profile, folder, vars] of FOLDERS) {
    test(`${name}: ${folder} turned into a link stops the next run, a review and a chat`, async () => {
      moreEnv = setting(vars);
      await mkdir(under(folder), { recursive: true });
      await open({ global: { agents: agentsOf(profile) } });
      const first = await started();
      await replaceByLink(under(folder), home);
      const why = `${under(folder)} is a link to ${home}. omac would open what it leads to`;
      const second = await next(first);
      expect(second.error).toContain(why);
      expect(second.error).toContain("put the folder itself there");
      expect(second.run.state).toBe("failed");
      const talk = await chat();
      expect(talk).toMatchObject({ kind: "chat", state: "failed" });
      expect(talk.error).toContain(why);
      expect((await review(first)).error).toContain(why);
      expect(starts()).toBe(1);
      // Nothing of the refused runs stays, and with the folder back they start.
      await dispatcher.pass();
      expect(await profiles()).toEqual([]);
      await sh(["rm", under(folder)]);
      await mkdir(under(folder));
      expect((await chat("c_000000000002")).error).toBeUndefined();
      expect(starts()).toBe(2);
    });
  }

  test("an account's config home, for an implementation, a review and a chat run", async () => {
    const account = { provider: "anthropic", kind: "subscription", harness: "claude" } as const;
    const model = { anthropic: { model: "claude-standard" } };
    await mkdir(join(home, ".claude-work"));
    // Not opened for this account, so the person's own link there is no matter.
    await symlink(documents(), join(home, ".claude"));
    await open({
      global: {
        agents: SANDBOXED,
        accounts: { work: { ...account, env: { CLAUDE_CONFIG_DIR: "~/.claude-work" } } },
        pool: { order: ["work"] },
        tiers: { light: model, standard: model, strong: model },
      },
    });
    const first = await started();
    expect(first.account).toBe("work");
    expect(runtime.callsOf("start")[0]?.options.env?.CLAUDE_CONFIG_DIR).toBe(
      join(home, ".claude-work"),
    );
    await replaceByLink(join(home, ".claude-work"), home);
    const why = `${join(home, ".claude-work")} is a link to ${home}`;
    expect((await next(first)).error).toContain(why);
    expect((await chat()).error).toContain(why);
    expect((await review(first)).error).toContain(why);
    expect(starts()).toBe(1);
  });

  test("the person's own link is refused too, also one that leads nowhere", async () => {
    await symlink(join(home, "dotfiles/claude"), join(home, ".claude"));
    await open();
    expect(await refused()).toContain(`${join(home, ".claude")} is a link to nowhere`);
  });

  test("a parent a set lets runs write, for a run without that set too", async () => {
    await mkdir(join(home, ".local/share/claude"), { recursive: true });
    const permissions = { data: { write: ["~/.local/share"] } };
    await open({ status: "backlog", global: { permissions } });
    await mkdir(join(documents(), "claude"));
    await replaceByLink(join(home, ".local/share"), documents());
    const run = await chat();
    expect(run.error).toContain(`${join(home, ".local/share")} is a link in a place runs can`);
    expect(starts()).toBe(0);
  });

  test("the person's own link above it, where no run can write, is theirs", async () => {
    await mkdir(join(documents(), "share/claude"), { recursive: true });
    await symlink(documents(), join(home, ".local"));
    await open();
    await started();
  });

  test("a config home that is a closed folder", async () => {
    moreEnv = { CLAUDE_CONFIG_DIR: join(home, ".config/omac") };
    await open();
    expect(await refused()).toContain("is omac's config");
  });

  test("a relative config home, which would be in the worktree", async () => {
    moreEnv = { CLAUDE_CONFIG_DIR: "claude" };
    await open();
    expect(await refused()).toContain("isn't named by a plain absolute path");
  });

  describe("the harness's program, whose folder omac opens", () => {
    const version = () => join(home, ".local/share/claude/versions/2.0.0");

    test("Claude Code in its own folder runs, until a run replaces it by a link or a script", async () => {
      await install(version());
      await mkdir(join(home, ".local/bin"), { recursive: true });
      await symlink(version(), join(home, ".local/bin/claude"));
      await open();
      const first = await started();
      await install(join(documents(), "tool"));
      await replaceByLink(version(), join(documents(), "tool"));
      const second = await next(first);
      expect(second.error).toContain(`${version()} is a link in a place runs can write`);
      await sh(["rm", version()]);
      await install(version(), `#!${documents()}/tool\n`);
      const third = await next(second.run);
      expect(third.error).toContain(`${version()} is a script in a place runs can write`);
      await install(version());
      expect((await next(third.run)).error).toBe("");
    });

    test("OpenCode in its own folder is refused: omac runs it outside the sandbox", async () => {
      const own = join(home, ".opencode/bin/opencode");
      await install(own);
      await mkdir(join(home, ".local/bin"), { recursive: true });
      await symlink(own, join(home, ".local/bin/opencode"));
      await open({ global: { agents: agentsOf(opencode) } });
      const why = await refused();
      expect(why).toContain(`${own} is in a place runs can write`);
      expect(why).toContain("npm install -g");
    });
  });

  describe("the folders omac opens beside each bin on the way to the program", () => {
    const local = (path: string) => join(home, ".local", path);
    /** Opens the board with a set that lets runs write the folder `write`. */
    async function setUp(profile: AgentProfile, write: string): Promise<void> {
      await mkdir(under(write), { recursive: true });
      await open({
        global: { agents: agentsOf(profile), permissions: { data: { write: [write] } } },
      });
    }
    /** What a start says once a run has put a link at `folder`, for each kind of run. */
    async function stopsEachKind(folder: string): Promise<void> {
      const first = await started();
      await replaceByLink(folder, documents());
      const why = `${folder} is a link in a place runs can write`;
      const second = await next(first);
      expect(second.error).toContain(why);
      expect(second.run.state).toBe("failed");
      expect((await chat()).error).toContain(why);
      expect((await review(first)).error).toContain(why);
      expect(starts()).toBe(1);
    }

    for (const [name, profile] of [
      ["claude", omac],
      ["opencode", opencode],
    ] as const) {
      test(`${name}: a link in place of ~/.local/lib stops the next run, a review and a chat`, async () => {
        await install(join(root, "app", name));
        await mkdir(local("bin"), { recursive: true });
        await symlink(join(root, "app", name), local(`bin/${name}`));
        await setUp(profile, "~/.local/lib");
        await stopsEachKind(local("lib"));
      });

      test(`${name}: the lib of its interpreter, for each kind of run`, async () => {
        await install(join(root, "app", name), "#!/usr/bin/env -S board-node --flag\n");
        await install(join(home, "node/bin/board-node"));
        moreEnv = { PATH: `${join(root, "app")}:${join(home, "node/bin")}:${PATH}` };
        await setUp(profile, "~/node/lib");
        await stopsEachKind(join(home, "node/lib"));
      });
    }

    for (const folder of ["lib64", "libexec", "conf"]) {
      test(`so does one in place of ~/.local/${folder}`, async () => {
        await install(local("bin/claude"));
        await setUp(omac, `~/.local/${folder}`);
        await replaceByLink(local(folder), documents());
        expect(await refused()).toContain(`${local(folder)} is a link in a place runs can write`);
      });
    }

    test("an interpreter that is itself such a link, named by its path", async () => {
      await install(join(root, "app/claude"), `#!${join(home, "node/board-node")}\n`);
      await install(join(home, "node/board-node"));
      await install(join(documents(), "tool"));
      moreEnv = { PATH: `${join(root, "app")}:${PATH}` };
      await setUp(omac, "~/node");
      const first = await started();
      await replaceByLink(join(home, "node/board-node"), join(documents(), "tool"));
      expect((await next(first)).error).toContain(
        `the interpreter of the program claude: ${join(home, "node/board-node")} is a link`,
      );
    });

    test("beside a link halfway, and beside a bin that is itself a link", async () => {
      await install(join(root, "app/claude"));
      await mkdir(join(home, "tool/bin"), { recursive: true });
      await symlink("../../../app/claude", join(home, "tool/bin/claude"));
      await mkdir(join(home, "first/bin"), { recursive: true });
      await symlink("../../tool/bin/claude", join(home, "first/bin/claude"));
      await mkdir(join(home, "other"));
      await symlink("../first/bin", join(home, "other/bin"));
      moreEnv = { PATH: `${join(home, "other/bin")}:${PATH}` };
      await setUp(omac, "~/other/lib");
      const first = await started();
      await replaceByLink(join(home, "other/lib"), documents());
      const second = await next(first);
      expect(second.error).toContain(
        `${join(home, "other/lib")} is a link in a place runs can write`,
      );
      await sh(["rm", join(home, "other/lib")]);
      // The person's own, where no run can write, but to a closed folder.
      await symlink(join(home, ".ssh"), join(home, "tool/conf"));
      await mkdir(join(home, ".ssh"));
      const third = await next(second.run);
      expect(third.error).toContain(`omac opens ${join(home, "tool/conf")}, but`);
      await sh(["rm", join(home, "tool/conf")]);
      await symlink(documents(), join(home, "tool/conf"));
      expect((await next(third.run)).error).toBe("");
    });

    test("nothing beside a bin in the home folder, which omac doesn't open", async () => {
      await install(join(home, "bin/claude"));
      moreEnv = { PATH: `${join(home, "bin")}:${PATH}` };
      await symlink(join(home, ".ssh"), join(home, "lib"));
      await mkdir(join(home, ".ssh"));
      await open();
      await started();
    });
  });

  test("a folder of the agents' on the PATH, or a relative one", async () => {
    await mkdir(join(home, ".opencode/bin"), { recursive: true });
    moreEnv = { PATH: `${PATH}:${join(home, ".opencode/bin")}` };
    await open();
    const first = await refused();
    expect(first).toContain(`the PATH there has ${join(home, ".opencode/bin")}`);
    moreEnv = { PATH: `${PATH}:` };
    expect((await chat()).error).toContain("an entry that isn't an absolute folder");
    expect(starts()).toBe(0);
  });

  test("omac's own settings in the worktree, for the next run and a review", async () => {
    await open();
    const first = await started();
    const file = join(first.worktree as string, ".opencode/oh-my-agentic-coder.yaml");
    await mkdir(dirname(file));
    await writeFile(file, "cache:\n  scope: global\n");
    const second = await next(first);
    expect(second.error).toContain("settings for omac itself (.opencode/oh-my-agentic-coder.yaml)");
    await writeFile(file, "\n");
    const third = await next(second.run);
    expect(third.error).toBe("");
    await writeFile(join(dirname(file), "skill-config.yaml"), "skills: {}\n");
    await git("-C", first.worktree as string, "add", "-A");
    expect((await review(third.run)).error).toContain("(.opencode/skill-config.yaml)");
    expect(starts()).toBe(2);
  });

  describe("omac's own config, which holds the launch command", () => {
    const command = (...flags: string[]) =>
      `sandbox:\n  default_profile: mine\n  profiles:\n    mine:\n      command: ${JSON.stringify([
        ...["{{self}}", "sandbox", "run", "--profile", "mine", "--allow-file", "{{socket}}"],
        ...[...flags, "--open-port", "{{tcp_port}}", "--", "/usr/bin/env", "A=1"],
        ...["{{inner_cmd}}", "{{inner_args}}"],
      ])}\n`;

    test("a flag that would widen every run stops it; an env prefix doesn't", async () => {
      const file = join(home, ".config/omac/config.yaml");
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, command());
      await open();
      const first = await started();
      await writeFile(file, command("--allow", "~/work"));
      const why = "sandbox.profiles.mine.command has --allow, which omac would apply to every run";
      expect((await next(first)).error).toContain(why);
      expect((await chat()).error).toContain(why);
      expect((await review(first)).error).toContain(why);
      expect(starts()).toBe(1);
    });

    test("the one omac reads, in $XDG_CONFIG_HOME", async () => {
      moreEnv = { XDG_CONFIG_HOME: join(home, "xdg") };
      await mkdir(join(home, "xdg/omac"), { recursive: true });
      await writeFile(join(home, "xdg/omac/config.yaml"), command("--open-port", "22"));
      await open();
      expect(await refused()).toContain("has --open-port");
    });

    test("one that leads to a folder a set lets runs write", async () => {
      await mkdir(join(home, ".config/omac"), { recursive: true });
      await writeFile(join(documents(), "config.yaml"), command());
      await symlink(join(documents(), "config.yaml"), join(home, ".config/omac/config.yaml"));
      await open({ global: { permissions: { notes: { write: ["~/documents"] } } } });
      expect(await refused()).toContain(
        "~/.config/omac/config.yaml, which says what omac allows, leads to",
      );
    });
  });
});

test("a chat run gets its own read-only profile, git config and scratch folder, gone when it ends", async () => {
  await open({ status: "backlog", approved: [] });
  const at = NOW.toISOString();
  const result = await dispatcher.chat(store.project("dash") as Project, {
    create: {
      id: "c_000000000001",
      project: "dash",
      title: "Status",
      created: at,
      updated: at,
    } as never,
    messages: [],
  });
  const run = store.run(result.run.id) as Run;
  expect(run).toMatchObject({
    kind: "chat",
    permissions: { sets: ["readonly"], enforced: true },
    sandbox_profile: `board-${run.id}`,
    scratch: join(root, "tmp", `board-${run.id}`),
  });
  const start = runtime.callsOf("start")[0];
  expect(start?.argv.slice(-2)).toEqual(["--sandbox-profile", `board-${run.id}`]);
  expect(start?.options.env).toMatchObject({
    TMPDIR: run.scratch as string,
    GIT_CONFIG_GLOBAL: run.git_config as string,
  });
  const { allow, read } = (await profileOf(run)).filesystem;
  expect(allow).toEqual([run.scratch as string]);
  expect(read).toContain(run.worktree as string);
  await end(run);
  await dispatcher.pass();
  expect(await profiles()).toEqual([]);
  expect(existsSync(run.scratch as string)).toBe(false);
});

test("the folder of the board's branches stays when git packs them under a run", async () => {
  await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Pat\n\temail = pat@example.com\n");
  await open();
  const run = await started();
  const clone = run.clone as string;
  // gc alone can make the folder again after it packed the branches, so each step is looked at.
  for (const pack of [
    ["pack-refs", "--all", "--prune"],
    ["gc", "-q"],
  ]) {
    await git("-C", clone, ...pack);
    expect(existsSync(join(clone, ".git/refs/heads/board"))).toBe(true);
    expect(existsSync(join(clone, ".git/logs/refs/heads/board"))).toBe(true);
  }
  // git takes nothing in it for a branch, nor for damage.
  expect(await git("-C", clone, "for-each-ref", "--format=%(refname)", "refs/heads/board")).toBe(
    "refs/heads/board/DASH-1",
  );
  expect(await sh(["git", "-C", clone, "fsck"])).toMatchObject({ code: 0, stderr: "" });
  await writeFile(join(run.worktree as string, "a.txt"), "two\n");
  expect(await asRun(run, ["git", "commit", "-qam", "Second"])).toMatchObject({ code: 0 });
});

test("a review run gets its own read-only profile, git config and scratch folder", async () => {
  await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Pat\n\temail = pat@example.com\n");
  await open();
  const implementer = await started();
  const worktree = implementer.worktree as string;
  await writeFile(join(worktree, "a.txt"), "two\n");
  await git("-C", worktree, "commit", "-qam", "Second");
  await submitRun(store, runtime, implementer, "DASH-1", "Done", NOW);
  await store.updateRun(implementer.id, (r) => ({
    ...r,
    state: "submitted",
    ended_at: NOW.toISOString(),
  }));
  await dispatcher.pass();
  const run = store.runs().find((r) => r.kind === "review") as Run;
  expect(run).toMatchObject({
    permissions: { sets: ["readonly"], enforced: true },
    sandbox_profile: `board-${run.id}`,
    scratch: join(root, "tmp", `board-${run.id}`),
  });
  const start = runtime.callsOf("start").at(-1);
  expect(start?.argv.slice(-2)).toEqual(["--sandbox-profile", `board-${run.id}`]);
  expect(start?.options.env).toMatchObject({
    TMPDIR: run.scratch as string,
    GIT_CONFIG_GLOBAL: run.git_config as string,
  });
  const profile = await profileOf(run);
  expect(profile.filesystem.allow).toEqual([run.scratch as string]);
  expect(profile.filesystem.read).toEqual(
    expect.arrayContaining([run.worktree as string, join(run.clone as string, ".git")]),
  );
  expect(profile.network.allow_domain).toEqual(["api.anthropic.com", "platform.claude.com"]);

  // It reads the change, with the person's own git config closed to it.
  await writeFile(join(home, ".gitconfig"), "[not a config");
  expect(await asRun(run, ["git", "status", "--short"])).toMatchObject({ code: 0, stderr: "" });
  const diff = await asRun(run, ["git", "diff", "origin/main...HEAD"]);
  expect(diff.stdout).toContain("+two");
  await writeFile(join(home, ".gitconfig"), "");

  await end(run);
  await dispatcher.pass();
  expect(existsSync(run.scratch as string)).toBe(false);
  expect(existsSync(join(omacDir(), `sandbox-profiles/board-${run.id}.json`))).toBe(false);
  expect(errors).toEqual([]);
});

describe("what omac needs of the paths", () => {
  test("the scratch folder leaves room for omac's socket under it on macOS", async () => {
    const long = join(root, "a".repeat(60));
    await mkdir(long);
    tmp = long;
    await open({ status: "backlog" });
    const result = await dispatcher.plan(store.project("dash") as never, "Add a health page");
    const scratch = store.run(result.run.id)?.scratch as string;
    try {
      expect(`${scratch}/omac/omac-4294967295/bridge.sock`.length).toBeLessThan(104);
      expect((await stat(scratch)).mode & 0o777).toBe(0o700);
    } finally {
      await removeDir(scratch);
    }
  });

  test("the profile is where each omac looks for it when XDG_CONFIG_HOME is set", async () => {
    const xdg = join(root, "xdg");
    await mkdir(join(xdg, "omac"), { recursive: true });
    await writeFile(
      join(xdg, "omac/sidecar.json"),
      JSON.stringify({ version: 2, registered: [{ name: "board-bridge" }] }),
    );
    moreEnv = { XDG_CONFIG_HOME: xdg };
    await open();
    const run = await started();
    const copies = [omacDir(), join(xdg, "omac")].map((dir) =>
      join(dir, `sandbox-profiles/board-${run.id}.json`),
    );
    expect(copies.map((file) => existsSync(file))).toEqual([true, true]);
    await end(run);
    await dispatcher.pass();
    expect(copies.map((file) => existsSync(file))).toEqual([false, false]);
  });

  test("the run can read the folder a skill in the harness's own links to", async () => {
    const real = join(home, ".agents/skills/board-bridge");
    await mkdir(real, { recursive: true });
    await mkdir(join(home, ".claude/skills"), { recursive: true });
    const link = join(home, ".claude/skills/board-bridge");
    await symlink(real, link);
    await writeFile(
      join(omacDir(), "sidecar.json"),
      JSON.stringify({ version: 2, registered: [{ name: "board-bridge", skill_dir: link }] }),
    );
    await open();
    expect((await profileOf(await started())).filesystem.read).toContain(real);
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

  test("a folder the closed worktree root links to", async () => {
    await mkdir(join(root, "disk/wt/dash"), { recursive: true });
    await symlink(join(root, "disk/wt"), join(home, "wt"));
    await withSet({ write: [join(root, "disk/wt/dash")] }, { worktree_root: "~/wt" });
    expect(await refused()).toContain("is inside the worktree root");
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
    "home=/home/dev\nworktree=/w\ngit=/c/.git\nadmin=/c/.git/worktrees/w\ngit_config=/g\npath=0 d /data\nend=yes\n";
  expect(parseProfileFacts(whole, ["/data"]).paths.get("/data")).toEqual({
    real: "/data",
    directory: true,
  });
  expect(() => parseProfileFacts(whole.replace("end=yes\n", ""), [])).toThrow("didn't finish");
  expect(() => parseProfileFacts(whole.replace("admin=/", "admin="), [])).toThrow("no admin");
});
