/**
 * `board engine move --to <node>` (§4.5): a single-node setup, with the real
 * engine running in this process through the fake runtime, moves to a
 * pretend node: a temporary home folder whose scripts run in the real `sh`
 * (with real git), with fake `hc`, `uname`, `loginctl` and `systemctl`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseGlobalConfig, type Run } from "@herdr-board/core";
import { git, Store } from "@herdr-board/engine";
import { type Engine, startEngine } from "@herdr-board/engine/main";
import { copyFile, fakeProgram } from "../../test/fake-program.ts";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { ENGINE_LABEL, ENGINE_TERMINAL_NAME } from "./commands/engine.ts";
import { SH_TIMEOUT_MS } from "./commands/engine-install.ts";
import { absolutePaths, COPY_TIMEOUT_MS, planNodeConfig } from "./commands/engine-move.ts";
import type { ExecResult } from "./context.ts";
import { type CliOptions, main } from "./main.ts";
import { Progress } from "./progress.ts";

/** herdr-core on the node: the engine "runs" while `.hc/engine` exists. */
const FAKE_HC = `#!/bin/sh
d="$HOME/.hc"; mkdir -p "$d"
echo "$*" >> "$d/log"
case "$1" in
  keep|rm) exit 0 ;;
  kill)
    if [ "$2" = board-engine ] && [ -f "$d/engine" ]; then rm -f "$d/engine"; exit 0; fi
    exit 1 ;;
  run)
    for a; do bin="$a"; done
    if [ -f "$d/engine" ]; then echo "the name board-engine is taken" >&2; exit 1; fi
    "$bin" --version > "$d/engine" || exit 1
    mkdir -p "$HOME/.config/herdr-board"
    [ -f "$HOME/.config/herdr-board/token" ] || echo "node-token" > "$HOME/.config/herdr-board/token"
    # As an engine does on a folder without data: lays it out.
    mkdir -p "$HOME/.local/share/herdr-board/projects" "$HOME/.local/share/herdr-board/runtime"
    echo "board-engine $(cat "$d/engine") listening on http://100.64.0.5:7317/" > "$d/output"
    echo '{"address":"t9"}' ;;
  ls)
    if [ -f "$d/engine" ]; then s=live; else s=finished; fi
    echo "{\\"terminals\\":[{\\"address\\":\\"t9\\",\\"name\\":\\"board-engine\\",\\"state\\":\\"$s\\"}]}" ;;
  read) cat "$d/output" 2>/dev/null ;;
esac
`;
const FAKES: Record<string, string> = {
  hc: FAKE_HC,
  uname: `#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n`,
  loginctl: "#!/bin/sh\necho yes\n",
  systemctl: "#!/bin/sh\nexit 0\n",
};
const NODE_URL = "http://100.64.0.5:7317";

let root: string;
let home: string;
let configDir: string;
let nodeHome: string;
let fakeBin: string;
let port: number;
let runtime: FakeRuntime;
let engine: Engine | undefined;

beforeEach(async () => {
  root = await tempDir();
  home = join(root, "laptop");
  configDir = join(home, ".config", "herdr-board");
  nodeHome = join(root, "node");
  fakeBin = join(root, "fakebin");
  await mkdir(configDir, { recursive: true });
  await mkdir(nodeHome, { recursive: true });
  await mkdir(fakeBin);
  for (const [name, text] of Object.entries(FAKES)) {
    await fakeProgram(join(fakeBin, name), text);
  }
  port = freePort();
  runtime = new FakeRuntime();
  runtime.program(ENGINE_TERMINAL_NAME, {
    start: async (terminal) => {
      try {
        engine = await startEngine({
          update: false,
          home,
          configDir,
          runtime: () => runtime,
          nodeCheckInterval: 3_600_000,
          // Nothing is committed while it runs: stopping must commit it.
          store: { commitInterval: 3_600_000, watchDebounce: 20 },
        });
      } catch (error) {
        terminal.print(`board-engine: ${(error as Error).message}`).exit(1);
      }
    },
  });
  // herdr-core hangs the engine up; the real engine then stops (SIGHUP).
  const kill = runtime.kill.bind(runtime);
  runtime.kill = async (address) => {
    const info = await kill(address);
    if (info.name === ENGINE_TERMINAL_NAME) {
      await engine?.stop();
      engine = undefined;
    }
    return info;
  };
  await writeFile(
    join(configDir, "config.toml"),
    `data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`,
  );
  await writeFile(join(configDir, "client.toml"), `url = "http://127.0.0.1:${port}"\n`);
});

afterEach(async () => {
  await engine?.stop();
  engine = undefined;
  await removeDir(root);
});

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = server.port as number;
  server.stop(true);
  return p;
}

const node = (path: string) => join(nodeHome, path);
/** The node's data folder: the default, in the config install creates. */
const NODE_DATA = ".local/share/herdr-board";
const localData = () => join(home, "data");

/** Runs a script as `ssh homelab sh -s` would, in the node's home folder. */
async function onNode(script: string): Promise<ExecResult> {
  const proc = Bun.spawn(["/bin/sh", "-s"], {
    cwd: nodeHome,
    env: { HOME: nodeHome, PATH: `${fakeBin}:/usr/bin:/bin` },
    stdin: new TextEncoder().encode(script),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

interface Result {
  code: number;
  out: string;
  err: string;
  /** The progress lines, each step's before it starts. */
  steps: string[];
}

async function board(argv: string[], options: CliOptions = {}): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const steps: string[] = [];
  const code = await main(argv, {
    home,
    configDir,
    cwd: root,
    env: {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    progress: new Progress((t) => steps.push(t)),
    runtime: () => runtime,
    startTimeoutMs: 5_000,
    startPollMs: 20,
    ...options,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), steps };
}

async function ok(...argv: string[]): Promise<string> {
  const result = await board(argv);
  if (result.code !== 0) throw new Error(`board ${argv.join(" ")}: ${result.err}`);
  return result.out;
}

/** The ssh and scp this machine runs, against the pretend node. */
async function exec(
  argv: readonly string[],
  opts: { input?: string; timeoutMs?: number } = {},
): Promise<ExecResult> {
  if (argv[0] === "scp") {
    const [from, to] = argv.slice(-2) as [string, string];
    await copyFile(from, node(to.slice(to.indexOf(":") + 1)));
    return { code: 0, stdout: "", stderr: "" };
  }
  expect(argv.slice(-3)).toEqual(["homelab", "sh", "-s"]);
  return onNode(opts.input ?? "");
}

/** The node's engine answers when the pretend hc says it runs. */
const nodeFetch = (async (url: string, init?: RequestInit) => {
  expect(url).toBe(`${NODE_URL}/v1/health`);
  const version = await readFile(node(".hc/engine"), "utf8").catch(() => null);
  if (version === null) throw new TypeError("connection refused");
  const token = (await readFile(node(".config/herdr-board/token"), "utf8")).trim();
  if (new Headers(init?.headers).get("authorization") !== `Bearer ${token}`) {
    return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
  }
  return Response.json({ status: "ok", version: version.trim() });
}) as unknown as typeof fetch;

async function engineBinary(version = "1.2.3"): Promise<string> {
  const path = join(root, `board-engine-${version}`);
  await fakeProgram(path, `#!/bin/sh\necho ${version}\n`);
  return path;
}

async function move(...extra: string[]): Promise<Result> {
  const bin = await engineBinary();
  return board(["engine", "move", "--to", "homelab", "--bin", bin, ...extra], {
    exec,
    fetch: nodeFetch,
    ask: async () => undefined,
  });
}

/** `board --json engine move --to homelab`, the node's config in place. */
async function moveJson(): Promise<Result> {
  const bin = await engineBinary();
  return board(["--json", "engine", "move", "--to", "homelab", "--bin", bin], {
    exec,
    fetch: nodeFetch,
    ask: async () => undefined,
  });
}

/** A run that ended, as the engine records it (§7.8). */
const FINISHED_RUN: Run = {
  id: "r_1",
  kind: "implement",
  project: "scratch",
  ticket: "SCR-1",
  profile: "implementer",
  node: "self",
  terminal: "t3",
  worktree: null,
  branch: null,
  state: "submitted",
  started_at: "2026-12-01T12:00:00.000Z",
  ended_at: "2026-12-01T12:30:00.000Z",
};

/** A single-node setup with a project, tickets, a run and an inbox, its engine running. */
async function singleNode(runs: Run[] = [FINISHED_RUN]): Promise<void> {
  await ok("init");
  await mkdir(join(localData(), "runtime"), { recursive: true });
  await writeFile(
    join(localData(), "runtime", "runs.jsonl"),
    runs.map((r) => `${JSON.stringify(r)}\n`).join(""),
  );
  await ok("engine", "start");
  await ok(
    "project",
    "add",
    "scratch",
    "--name",
    "Scratch",
    "--key-prefix",
    "SCR",
    "--repo",
    "git@example.com:a/scratch.git",
    "--base-branch",
    "main",
  );
  for (const title of ["First", "Second", "Third"]) {
    await ok("ticket", "new", "scratch", "--title", title, "--agent", "never");
  }
  await ok("ticket", "move", "SCR-1", "refined");
  await ok("ticket", "move", "SCR-2", "cancelled");
}

/** What a data folder holds: tickets, runs and history, as an engine would load them. */
async function contents(dir: string) {
  const store = await Store.open({ dataDir: dir, watch: false });
  try {
    return {
      tickets: store
        .tickets("scratch")
        .map((t) => ({ key: t.key, status: t.status, title: t.title }))
        .sort((a, b) => a.key.localeCompare(b.key)),
      runs: store.runs(),
      history: (await git(dir, ["log", "--format=%H %an %s"])).trim(),
    };
  } finally {
    await store.close();
  }
}

describe("board engine move --to <node>", () => {
  test("--update answers for the node's channel, as for install (spec §4.6)", async () => {
    await singleNode();
    const result = await move("--bind", "100.64.0.5:7317", "--update", "stable");
    expect(result.code).toBe(0);
    const text = await readFile(node(".config/herdr-board/config.toml"), "utf8");
    expect(text).toContain('[update]\nchannel = "stable"');
  });

  test("moves a single-node setup without losing tickets, runs or history", async () => {
    await singleNode();
    const result = await move("--bind", "100.64.0.5:7317");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);

    // The engine here was stopped, and committed what was pending as it stopped.
    const terminals = await runtime.list("self", { [ENGINE_LABEL]: "1" });
    expect(terminals.every((t) => t.state === "finished")).toBe(true);
    expect(engine).toBeUndefined();
    expect((await git(localData(), ["status", "--porcelain"])).trim()).toBe("");

    // The node holds the same tickets, runs and history.
    const here = await contents(localData());
    const there = await contents(node(NODE_DATA));
    expect(here.tickets).toEqual([
      { key: "SCR-1", status: "refined", title: "First" },
      { key: "SCR-2", status: "cancelled", title: "Second" },
      { key: "SCR-3", status: "todo", title: "Third" },
    ]);
    expect(there.tickets).toEqual(here.tickets);
    expect(there.runs).toEqual(here.runs);
    expect(there.runs.map((r) => r.id)).toEqual(["r_1"]);
    expect(there.history).toBe(here.history);
    expect(here.history).toContain("SCR-1");
    // The rest of runtime/ went too, the lock didn't; nothing points back here.
    const runtimeHere = (await readdir(join(localData(), "runtime"))).filter(
      (f) => f !== "engine.lock",
    );
    for (const file of runtimeHere) {
      expect(await readFile(node(`${NODE_DATA}/runtime/${file}`), "utf8")).toBe(
        await readFile(join(localData(), "runtime", file), "utf8"),
      );
    }
    expect((await stat(node(`${NODE_DATA}/runtime/runs.jsonl`))).mode & 0o777).toBe(0o600);
    expect((await git(node(NODE_DATA), ["remote"])).trim()).toBe("");
    expect(await readdir(node(".cache/herdr-board"))).toEqual([]);

    // Started there, and this machine is its client now.
    expect(await readFile(node(".hc/engine"), "utf8")).toBe("1.2.3\n");
    const client = await readFile(join(configDir, "client.toml"), "utf8");
    expect(client).toContain(`url = "${NODE_URL}"`);
    expect(client).toContain('token_file = "~/.config/herdr-board/homelab.token"');
    expect(result.out).toContain("Stopped the engine here");
    expect(result.out).toContain(`Copied ${localData()} to homelab:${node(NODE_DATA)}`);
  });

  test("moving again copies nothing and restarts nothing", async () => {
    await singleNode();
    expect((await move("--bind", "100.64.0.5:7317")).code).toBe(0);
    const log = await readFile(node(".hc/log"), "utf8");
    const again = await board(
      ["--json", "engine", "move", "--to", "homelab", "--bin", await engineBinary()],
      { exec, fetch: nodeFetch },
    );
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    const answer = JSON.parse(again.out);
    expect(answer).toMatchObject({
      data: "present",
      engine: "running",
      local_engine: "not running",
      moved_aside: null,
    });
    expect(await readFile(node(".hc/log"), "utf8")).toBe(log);
  });

  test("after install, replaces the node's empty data folder and keeps it aside", async () => {
    await singleNode();
    const bin = await engineBinary();
    const installed = await board(
      ["engine", "install", "--on", "homelab", "--bin", bin, "--bind", "100.64.0.5:7317"],
      { exec, fetch: nodeFetch },
    );
    expect(installed.code).toBe(0);
    // The node's engine made its folder: no projects.
    expect(await readdir(node(`${NODE_DATA}/projects`))).toEqual([]);

    const result = await move();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect((await contents(node(NODE_DATA))).tickets.map((t) => t.key)).toEqual([
      "SCR-1",
      "SCR-2",
      "SCR-3",
    ]);
    const aside = (await readdir(node(".local/share"))).filter((f) =>
      f.startsWith("herdr-board.before-move-"),
    );
    expect(aside).toHaveLength(1);
    // The node's engine was ended and started again on the moved folder.
    expect(await readFile(node(".hc/log"), "utf8")).toMatch(/kill board-engine[\s\S]*run /);
  });

  test("copies the global workflow.toml, and refuses one that differs on the node", async () => {
    await singleNode();
    // Without a final newline: copied byte for byte, so moving again finds the same file.
    const workflow = "# the person's workflow";
    await writeFile(join(configDir, "workflow.toml"), workflow);
    await mkdir(node(".config/herdr-board"), { recursive: true });
    await writeFile(node(".config/herdr-board/workflow.toml"), "# another\n");
    const refused = await move("--bind", "100.64.0.5:7317");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("workflow.toml on homelab differs");
    // Refused before anything stopped.
    expect(engine).toBeDefined();

    await rm(node(".config/herdr-board/workflow.toml"));
    expect((await move()).code).toBe(0);
    expect(await readFile(node(".config/herdr-board/workflow.toml"), "utf8")).toBe(workflow);
    const again = await moveJson();
    expect(again.err).toBe("");
    expect(JSON.parse(again.out)).toMatchObject({ workflow: "present", engine: "running" });
  });

  test("carries the global config's settings over; the node keeps its own address", async () => {
    await singleNode();
    // Settings the engine here was configured with (written after it started,
    // so its fake runtime needn't know the worker).
    const settings = [
      'data_dir = "~/data"',
      `bind = "127.0.0.1:${port}"`,
      'public_url = "http://laptop.example:7317"',
      "max_agents = 5",
      'stop_grace = "10m"',
      'due_warning = "1d"',
      "[review]",
      'human = "always"',
      "[agents.fast]",
      'argv = ["claude", "--fast"]',
      "[inbox.weights]",
      "agent_blocked = 9",
      "[nodes.self]",
      'roles = ["control", "worker"]',
      "[nodes.gpu-box]",
      'roles = ["worker"]',
      "",
    ].join("\n");
    await writeFile(join(configDir, "config.toml"), settings);
    const result = await move("--bind", "100.64.0.5:7317");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Carried the settings of");

    const text = await readFile(node(".config/herdr-board/config.toml"), "utf8");
    const there = parseGlobalConfig(text);
    if (!there.ok) throw new Error(JSON.stringify(there.issues));
    expect(there.value).toEqual({
      // The node's own, as install wrote them.
      data_dir: "~/.local/share/herdr-board",
      bind: "100.64.0.5:7317",
      // This machine's settings.
      max_agents: 5,
      stop_grace: "10m",
      due_warning: "1d",
      review: { human: "always" },
      agents: { fast: { argv: ["claude", "--fast"] } },
      inbox: { weights: { agent_blocked: 9 } },
      nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
      // The node's own, as install wrote it.
      update: { channel: "off" },
    });
    // The file install wrote is kept beside it.
    expect(await readFile(node(".config/herdr-board/config.toml.before-move"), "utf8")).toContain(
      'bind = "100.64.0.5:7317"',
    );

    // Moving again finds the same settings and changes nothing.
    const again = await moveJson();
    expect(again.err).toBe("");
    expect(JSON.parse(again.out)).toMatchObject({ settings: "same", engine: "running" });
    expect(await readFile(node(".config/herdr-board/config.toml"), "utf8")).toBe(text);
  });

  test("warns about carried settings that name this machine's absolute paths", async () => {
    await singleNode();
    await writeFile(
      join(configDir, "config.toml"),
      [
        'data_dir = "~/data"',
        `bind = "127.0.0.1:${port}"`,
        'worktree_root = "/Users/someone/worktrees"',
        "[agents.fast]",
        'argv = ["/opt/homebrew/bin/claude", "--fast"]',
        "[agents.slow]",
        'argv = ["claude"]',
        "",
      ].join("\n"),
    );
    const result = await move("--bind", "100.64.0.5:7317");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "Check these settings on homelab: they name absolute paths of this machine",
    );
    expect(result.out).toContain("worktree_root = /Users/someone/worktrees");
    expect(result.out).toContain("agents.fast.argv = /opt/homebrew/bin/claude");
    expect(result.out).not.toContain("agents.slow");
    // Carried as they are.
    const text = await readFile(node(".config/herdr-board/config.toml"), "utf8");
    expect(text).toContain("/Users/someone/worktrees");
  });

  test("gives the copy of the data folder longer than a script's usual minute", async () => {
    await singleNode();
    const timeouts: (number | undefined)[] = [];
    const timed = async (
      argv: readonly string[],
      opts: { input?: string; timeoutMs?: number } = {},
    ) => {
      if (opts.input?.includes("clone --quiet")) timeouts.push(opts.timeoutMs);
      return exec(argv, opts);
    };
    const result = await board(
      [
        "engine",
        "move",
        "--to",
        "homelab",
        "--bin",
        await engineBinary(),
        "--bind",
        "100.64.0.5:7317",
      ],
      { exec: timed, fetch: nodeFetch, ask: async () => undefined },
    );
    expect(result.err).toBe("");
    expect(timeouts).toEqual([COPY_TIMEOUT_MS]);
    expect(COPY_TIMEOUT_MS).toBeGreaterThan(SH_TIMEOUT_MS);
  });

  test("leaves the node's config as it was when the engine here doesn't stop", async () => {
    await singleNode();
    await writeFile(
      join(configDir, "config.toml"),
      `data_dir = "~/data"\nbind = "127.0.0.1:${port}"\nmax_agents = 5\n`,
    );
    // herdr-core hangs the terminal up, but the engine keeps the data folder.
    runtime.kill = FakeRuntime.prototype.kill.bind(runtime);
    const result = await board(
      [
        "engine",
        "move",
        "--to",
        "homelab",
        "--bin",
        await engineBinary(),
        "--bind",
        "100.64.0.5:7317",
      ],
      { exec, fetch: nodeFetch, startTimeoutMs: 200 },
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("another engine is using this data folder");
    expect(engine).toBeDefined();
    // As install wrote it: this machine's settings weren't carried over.
    const text = await readFile(node(".config/herdr-board/config.toml"), "utf8");
    expect(text).toContain('bind = "100.64.0.5:7317"');
    expect(text).not.toContain("max_agents");
    expect(
      await stat(node(".config/herdr-board/config.toml.before-move")).catch(() => null),
    ).toBeNull();
  });

  test("refuses a node config with other settings, before stopping anything", async () => {
    await singleNode();
    await writeFile(
      join(configDir, "config.toml"),
      `data_dir = "~/data"\nbind = "127.0.0.1:${port}"\nmax_agents = 5\n[review]\nhuman = "always"\n`,
    );
    await mkdir(node(".config/herdr-board"), { recursive: true });
    const nodeConfig = 'bind = "100.64.0.5:7317"\nmax_agents = 2\n';
    await writeFile(node(".config/herdr-board/config.toml"), nodeConfig);
    const result = await move();
    expect(result.code).toBe(1);
    expect(result.err).toContain("config.toml on homelab has other settings");
    expect(result.err).toContain("(max_agents, review)");
    expect(engine).toBeDefined();
    expect(await readFile(node(".config/herdr-board/config.toml"), "utf8")).toBe(nodeConfig);
  });

  test("when the copy fails after the engine here stopped, says how to go on", async () => {
    await singleNode();
    const failingCopy = async (argv: readonly string[], opts: { input?: string } = {}) =>
      argv[0] === "scp" && String(argv.at(-1)).endsWith("data.bundle")
        ? { code: 1, stdout: "", stderr: "scp: disk full" }
        : exec(argv, opts);
    const result = await board(
      [
        "engine",
        "move",
        "--to",
        "homelab",
        "--bin",
        await engineBinary(),
        "--bind",
        "100.64.0.5:7317",
      ],
      { exec: failingCopy, fetch: nodeFetch },
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("scp: disk full");
    expect(result.err).toContain("The engine here is stopped and client.toml still points here");
    expect(result.err).toContain("board engine move --to homelab again");
    expect(result.err).toContain("board engine start");
    expect(engine).toBeUndefined();

    // Running it again finishes the move.
    const again = await move();
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect((await contents(node(NODE_DATA))).tickets).toHaveLength(3);
  });

  test("refuses while runs are in progress, before touching the node", async () => {
    await singleNode();
    // Stopped, so it doesn't reconcile the pretend run at start-up (§7.8).
    const [terminal] = await runtime.list("self", { [ENGINE_LABEL]: "1" });
    await runtime.kill(terminal?.address ?? "");
    const working: Run = {
      ...FINISHED_RUN,
      id: "r_2",
      ticket: "SCR-3",
      state: "working",
      ended_at: null,
    };
    await writeFile(join(localData(), "runtime", "runs.jsonl"), `${JSON.stringify(working)}\n`, {
      flag: "a",
    });
    const result = await move("--bind", "100.64.0.5:7317");
    expect(result.code).toBe(1);
    expect(result.err).toContain("runs are in progress here: r_2 (SCR-3, working)");
    expect(await readdir(nodeHome)).toEqual([]);
  });

  test("refuses a node whose data folder holds other data", async () => {
    await singleNode();
    await mkdir(node(`${NODE_DATA}/projects/other`), { recursive: true });
    await onNode(
      `cd ${NODE_DATA} && git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -q --allow-empty -m other\n`,
    );
    const result = await move("--bind", "100.64.0.5:7317");
    expect(result.code).toBe(1);
    expect(result.err).toContain("holds other data");
    expect(engine).toBeDefined();
    expect(await readdir(node(`${NODE_DATA}/projects`))).toEqual(["other"]);
  });

  test("refuses without a data folder here", async () => {
    const result = await move("--bind", "100.64.0.5:7317");
    expect(result.code).toBe(1);
    expect(result.err).toContain("nothing to move");
  });
});

describe("[update] is the node's own (§4.5, §4.6)", () => {
  const stable = { channel: "stable", source: "https://mirror.example/board" } as const;

  test("isn't carried to a node without it, which stays off", () => {
    expect(planNodeConfig({ update: stable }, { bind: "100.64.0.5:7317" })).toEqual({
      action: "same",
    });
    const plan = planNodeConfig({ update: stable, max_agents: 5 }, { bind: "100.64.0.5:7317" });
    expect(plan).toMatchObject({
      action: "carry",
      config: { bind: "100.64.0.5:7317", max_agents: 5 },
      keys: ["max_agents"],
    });
    if (plan.action !== "carry") throw new Error(plan.action);
    expect(plan.config.update).toBeUndefined();
  });

  test("on the node, it neither refuses the move nor is lost", () => {
    const node = { bind: "100.64.0.5:7317", update: { channel: "off", interval: "1d" } } as const;
    expect(planNodeConfig({ update: stable }, node)).toEqual({ action: "same" });
    const plan = planNodeConfig({ update: stable, max_agents: 5 }, node);
    if (plan.action !== "carry") throw new Error(plan.action);
    // What the node then reads, not only the object.
    expect(parseGlobalConfig(plan.text)).toEqual({ ok: true, value: { ...node, max_agents: 5 } });
    expect(plan.text).toContain("tls_key, [update]");
  });

  test("a move keeps the node's and leaves this machine's behind", async () => {
    await singleNode();
    await writeFile(
      join(configDir, "config.toml"),
      `data_dir = "~/data"\nbind = "127.0.0.1:${port}"\nmax_agents = 5\n[update]\nchannel = "stable"\n`,
    );
    await mkdir(node(".config/herdr-board"), { recursive: true });
    await writeFile(
      node(".config/herdr-board/config.toml"),
      'bind = "100.64.0.5:7317"\n[update]\nchannel = "off"\ninterval = "1d"\n',
    );
    const result = await move();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const there = parseGlobalConfig(
      await readFile(node(".config/herdr-board/config.toml"), "utf8"),
    );
    expect(there).toEqual({
      ok: true,
      value: {
        bind: "100.64.0.5:7317",
        max_agents: 5,
        update: { channel: "off", interval: "1d" },
      },
    });
  });
});

describe("web_url is the node's own (§4.5, §13.2)", () => {
  test("a move keeps the node's and leaves this machine's behind", async () => {
    await singleNode();
    await writeFile(
      join(configDir, "config.toml"),
      `data_dir = "~/data"\nbind = "127.0.0.1:${port}"\nweb_url = "https://laptop.tailnet.example"\nmax_agents = 5\n`,
    );
    await mkdir(node(".config/herdr-board"), { recursive: true });
    await writeFile(
      node(".config/herdr-board/config.toml"),
      'bind = "100.64.0.5:7317"\nweb_url = "https://homelab.tailnet.example"\n',
    );
    const result = await move();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const text = await readFile(node(".config/herdr-board/config.toml"), "utf8");
    expect(parseGlobalConfig(text)).toEqual({
      ok: true,
      value: {
        bind: "100.64.0.5:7317",
        web_url: "https://homelab.tailnet.example",
        max_agents: 5,
      },
    });
  });

  test("isn't carried to a node without one", () => {
    const web_url = "https://laptop.tailnet.example";
    expect(planNodeConfig({ web_url }, { bind: "100.64.0.5:7317" })).toEqual({ action: "same" });
  });
});

describe("absolutePaths", () => {
  test("finds carried settings that name absolute paths, not the node's own", () => {
    expect(
      absolutePaths({
        data_dir: "/srv/board",
        tls_cert: "/etc/cert.pem",
        worktree_root: "/Users/someone/wt",
        agents: {
          a: { argv: ["/usr/local/bin/claude", "--model", "x"], prompt: "/prompts/p.md" },
          b: { argv: ["claude"] },
        },
      }),
    ).toEqual([
      { setting: "worktree_root", path: "/Users/someone/wt" },
      { setting: "agents.a.argv", path: "/usr/local/bin/claude" },
      { setting: "agents.a.prompt", path: "/prompts/p.md" },
    ]);
    expect(absolutePaths({ worktree_root: "~/wt" })).toEqual([]);
  });
});
