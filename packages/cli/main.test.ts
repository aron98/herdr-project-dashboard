/**
 * The `board` CLI end to end (§13.4): `board engine start` runs the engine
 * as a kept terminal through the fake runtime, whose `board-engine` program
 * starts the real engine in this process on a temporary home; every other
 * command talks to it over HTTP.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Health } from "@herdr-board/core";
import { RuntimeError } from "@herdr-board/engine";
import { type Engine, startEngine } from "@herdr-board/engine/main";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { READINESS_CHECK } from "../engine/nodes/service.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { ENGINE_LABEL, ENGINE_TERMINAL_NAME } from "./commands/engine.ts";
import { type CliOptions, globalFlags, main } from "./main.ts";

let home: string;
let configDir: string;
let port: number;
let runtime: FakeRuntime;
let engine: Engine | undefined;
/** What the fake `board-engine` program does instead of starting the engine. */
let engineFails: string | undefined;
/** Added to the fake runtime's clock, to start a terminal in the past. */
let clockOffset = 0;

beforeEach(async () => {
  home = await tempDir();
  configDir = join(home, ".config", "herdr-board");
  port = freePort();
  engineFails = undefined;
  clockOffset = 0;
  runtime = new FakeRuntime({ now: () => Date.now() + clockOffset });
  // The engine program: starts the engine in this process, or dies printing why.
  runtime.program(ENGINE_TERMINAL_NAME, {
    start: async (terminal) => {
      if (engineFails !== undefined) {
        terminal.print(engineFails).exit(1);
        return;
      }
      try {
        engine = await startEngine({
          update: false,
          home,
          configDir,
          runtime: () => runtime,
          nodeCheckInterval: 3_600_000,
          store: { commitInterval: 3_600_000, watchDebounce: 20 },
        });
      } catch (error) {
        terminal.print(`board-engine: ${(error as Error).message}`).exit(1);
      }
    },
  });
});

afterEach(async () => {
  await engine?.stop();
  engine = undefined;
  await removeDir(home);
});

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = server.port as number;
  server.stop(true);
  return p;
}

interface Result {
  code: number;
  out: string;
  err: string;
}

async function board(argv: string[], options: CliOptions = {}): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    home,
    configDir,
    env: {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    runtime: () => runtime,
    startTimeoutMs: 5_000,
    startPollMs: 20,
    ...options,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Runs a command that must succeed and returns its standard output. */
async function ok(...argv: string[]): Promise<string> {
  const result = await board(argv);
  if (result.code !== 0) {
    throw new Error(`board ${argv.join(" ")} exited ${result.code}: ${result.err}`);
  }
  return result.out;
}

async function okJson<T>(...argv: string[]): Promise<T> {
  return JSON.parse(await ok("--json", ...argv)) as T;
}

async function writeConfig(text: string): Promise<void> {
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "config.toml"), text);
}

/** `board init` and `board engine start` on a free port. */
async function initAndStart(): Promise<void> {
  await writeConfig(`data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`);
  await writeFile(join(configDir, "client.toml"), `url = "http://127.0.0.1:${port}"\n`);
  await ok("init");
  await ok("engine", "start");
}

interface TicketDetail {
  ticket: { key: string; status: string; title: string; body: string; depends_on?: string[] };
}

describe("a project's tickets through the default workflow, with the CLI only", () => {
  test("init, engine start, project add, ticket new | list | show | edit | move, inbox, workflow", async () => {
    await initAndStart();
    expect((await stat(join(home, "data", ".git"))).isDirectory()).toBe(true);
    expect((await stat(join(configDir, "token"))).mode & 0o777).toBe(0o600);
    const started = runtime.callsOf("start");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ node: "self", argv: ["board-engine"] });

    expect(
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
      ),
    ).toBe("Created project scratch (SCR)");
    expect(await ok("workflow", "validate", "scratch")).toBe("The workflow of scratch is valid");
    const shown = await ok("workflow", "show", "scratch");
    expect(shown).toContain("Workflow of scratch (from the default workflow)");
    expect(shown).toMatch(/human_review\s+in_progress\s+human/);

    for (const title of ["First", "Second", "Third"]) {
      await ok("ticket", "new", "scratch", "--title", title, "--agent", "never");
    }
    const list = await ok("ticket", "list", "scratch");
    expect(list.split("\n")).toEqual([
      expect.stringMatching(/^KEY\s+STATUS\s+TYPE\s+PRIO\s+TITLE$/),
      expect.stringMatching(/^SCR-1\s+todo\s+task\s+\S*\s+First$/),
      expect.stringMatching(/^SCR-2\s+todo\s+task\s+\S*\s+Second$/),
      expect.stringMatching(/^SCR-3\s+todo\s+task\s+\S*\s+Third$/),
    ]);
    const listed = await okJson<{ tickets: { key: string }[] }>("ticket", "list", "scratch");
    expect(listed.tickets.map((t) => t.key)).toEqual(["SCR-1", "SCR-2", "SCR-3"]);
    expect((await okJson<TicketDetail>("ticket", "show", "SCR-1")).ticket.title).toBe("First");
    expect(await ok("ticket", "show", "SCR-1")).toContain("status: todo");

    // The person's path: todo → refined → in_progress.
    expect(await ok("ticket", "move", "SCR-1", "refined")).toBe("SCR-1: todo → refined");
    expect(await ok("ticket", "move", "SCR-1", "in_progress")).toBe("SCR-1: refined → in_progress");
    expect(await ok("ticket", "move", "SCR-2", "cancelled")).toBe("SCR-2: todo → cancelled");
    await ok("ticket", "move", "SCR-3", "refined");
    await ok("ticket", "move", "SCR-3", "cancelled");

    // A dependency guard, then moves the workflow forbids a person.
    await ok("ticket", "new", "scratch", "--title", "Fourth", "--agent", "never");
    await ok("ticket", "new", "scratch", "--title", "Fifth", "--agent", "never");
    await ok("ticket", "edit", "SCR-4", "--depends-on", "SCR-5");
    await ok("ticket", "move", "SCR-4", "refined");
    const guarded = await board(["ticket", "move", "SCR-4", "in_progress"]);
    expect(guarded.code).toBe(1);
    expect(guarded.err).toContain("transition_rejected");
    expect(guarded.err).toContain("guard_failed deps_done: waiting for SCR-5");
    const rejected = await board(["--json", "ticket", "move", "SCR-5", "done"]);
    expect(rejected.code).toBe(1);
    expect(JSON.parse(rejected.out).error.code).toBe("transition_rejected");
    expect((await board(["ticket", "move", "SCR-1", "agent_review"])).code).toBe(1);
    expect((await board(["ticket", "move", "SCR-1", "cancelled"])).code).toBe(1);
    expect((await okJson<TicketDetail>("ticket", "show", "SCR-1")).ticket.status).toBe(
      "in_progress",
    );

    // Its runs and its state changes, when asked for (§9.3).
    const more = await ok("ticket", "show", "SCR-1", "--runs", "--history");
    expect(more).toContain("\nRuns:\n  none\n");
    expect(more).toMatch(/\nHistory:\n( {2}.*\n)* {2}.*in_progress.* {2}by human/);
    const both = await okJson<{ runs: unknown[]; history: unknown[] }>(
      "ticket",
      "show",
      "SCR-1",
      "--runs",
      "--history",
    );
    expect(both.runs).toEqual([]);
    expect(both.history.length).toBeGreaterThan(0);

    // Edit the title and body; clear the dependency.
    expect(
      await ok("ticket", "edit", "SCR-5", "--title", "Fifth, renamed", "--body", "New body.\n"),
    ).toBe("Updated SCR-5");
    await ok("ticket", "edit", "SCR-4", "--clear", "depends-on");
    const fifth = await okJson<TicketDetail>("ticket", "show", "SCR-5");
    expect(fifth.ticket).toMatchObject({ title: "Fifth, renamed", body: "New body.\n" });
    expect((await okJson<TicketDetail>("ticket", "show", "SCR-4")).ticket.depends_on).toBe(
      undefined,
    );
    const file = await readFile(join(home, "data/projects/scratch/tickets/SCR-5.md"), "utf8");
    expect(file).toContain("title: Fifth, renamed");

    // A ticket an agent would have taken to human_review, seeded by hand:
    // in_progress → agent_review is agent-only (`has_submission`), and agents
    // and `board submit` come with M5. Until then only the person's
    // transitions are taken with the CLI; this one is set up by hand.
    const seeded = file
      .replaceAll("SCR-5", "SCR-90")
      .replace("status: todo", "status: human_review")
      .replace("title: Fifth, renamed", "title: Seeded review");
    await writeFile(join(home, "data/projects/scratch/tickets/SCR-90.md"), seeded);
    const until = Date.now() + 5_000;
    let inbox = "";
    while (!inbox.includes("SCR-90") && Date.now() < until) {
      await Bun.sleep(20);
      inbox = await ok("inbox", "--project", "scratch");
    }
    expect(inbox).toMatch(/human_review\s+SCR-90\s+Seeded review/);
    // Approved: through merging, which a project without a pull request leaves at once (§8.5).
    expect(await ok("ticket", "move", "SCR-90", "merging")).toBe("SCR-90: human_review → done");
    expect(await ok("ticket", "move", "SCR-90", "in_progress")).toBe("SCR-90: done → in_progress");
    expect(await ok("inbox")).toBe("Inbox is empty");
    expect((await okJson<{ items: unknown[] }>("inbox")).items).toEqual([]);

    // Every change was made as `human` and is committed.
    await engine?.store.commit();
    const log = Bun.spawnSync(["git", "-C", join(home, "data"), "log", "--format=%B"]);
    expect(log.stdout.toString()).toContain("SCR-1: human");
  });
});

describe("board init", () => {
  test("writes config.toml with data_dir only if missing, and lays out the data folder", async () => {
    const first = await okJson<{ created_config: boolean; data_dir: string }>(
      "init",
      "--data-dir",
      "~/board-data",
    );
    expect(first).toMatchObject({ created_config: true, data_dir: join(home, "board-data") });
    expect(await readFile(join(configDir, "config.toml"), "utf8")).toContain(
      'data_dir = "~/board-data"',
    );
    expect((await stat(join(home, "board-data", ".git"))).isDirectory()).toBe(true);
    expect((await stat(join(home, "board-data", "projects"))).isDirectory()).toBe(true);
    // Again: the config stays, and --data-dir can't contradict it.
    expect((await okJson<{ created_config: boolean }>("init")).created_config).toBe(false);
    const contradicted = await board(["init", "--data-dir", "~/other"]);
    expect(contradicted.code).toBe(1);
  });

  test("a data folder the running engine holds is reported as in use", async () => {
    await initAndStart();
    expect(await ok("init")).toContain("is in use by the running engine");
  });
});

describe("board engine start", () => {
  test("runs the engine as a kept, labelled terminal named board-engine, once", async () => {
    await initAndStart();
    const [call] = runtime.callsOf("start");
    expect(call?.options).toMatchObject({
      name: "board-engine",
      labels: { [ENGINE_LABEL]: "1" },
      cwd: home,
    });
    const terminals = await runtime.list("self", { [ENGINE_LABEL]: "1" });
    expect(terminals).toHaveLength(1);
    // The runtime starts it kept, without a parent (D22).
    expect(terminals[0]?.parent).toBe(null);
    const again = await board(["engine", "start"]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("already running");
    expect(runtime.callsOf("start")).toHaveLength(1);
  });

  test("replaces the terminal herdr-core left in place of a crashed engine", async () => {
    await writeConfig(`data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`);
    await writeFile(join(configDir, "client.toml"), `url = "http://127.0.0.1:${port}"\n`);
    await ok("init");
    // A kept terminal whose engine crashed: herdr-core gave it a shell, which
    // holds no data folder. It started longer ago than an engine takes to start.
    runtime.program("/bin/bash", { start: () => {} });
    clockOffset = -60_000;
    const shell = await runtime.start("self", ["/bin/bash"], {
      name: ENGINE_TERMINAL_NAME,
      labels: { [ENGINE_LABEL]: "1" },
    });
    clockOffset = 0;
    const result = await board(["engine", "start"]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain(`Ended terminal ${shell.address}: no engine ran in it any more`);
    expect(result.out).toContain("board-engine started in terminal");
    const live = (await runtime.list("self", { [ENGINE_LABEL]: "1" })).filter(
      (t) => t.state === "live",
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.argv).toEqual([ENGINE_TERMINAL_NAME]);
    expect(engine).toBeDefined();
  });

  test("doesn't end an engine that is still starting and hasn't taken the data folder yet", async () => {
    await writeConfig(`data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`);
    await writeFile(join(configDir, "client.toml"), `url = "http://127.0.0.1:${port}"\n`);
    await ok("init");
    // The first start's engine, slow to reach the data folder.
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.program((argv) => argv[0] === ENGINE_TERMINAL_NAME && starting, {
      start: async () => {
        await slow;
        engine = await startEngine({
          update: false,
          home,
          configDir,
          runtime: () => runtime,
          nodeCheckInterval: 3_600_000,
          store: { commitInterval: 3_600_000, watchDebounce: 20 },
        });
      },
    });
    let starting = true;
    const first = await runtime.start("self", [ENGINE_TERMINAL_NAME], {
      name: ENGINE_TERMINAL_NAME,
      labels: { [ENGINE_LABEL]: "1" },
    });
    starting = false;
    const again = board(["engine", "start"]);
    await Bun.sleep(200);
    release();
    const result = await again;
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain(`already running in terminal ${first.address}`);
    expect(runtime.callsOf("kill")).toHaveLength(0);
    const live = (await runtime.list("self", { [ENGINE_LABEL]: "1" })).filter(
      (t) => t.state === "live",
    );
    expect(live.map((t) => t.address)).toEqual([first.address]);
    // It took the data folder; wait until it is up, so it stops after the test.
    const until = Date.now() + 5_000;
    while (engine === undefined && Date.now() < until) await Bun.sleep(10);
    expect(engine).toBeDefined();
  });

  test("refuses once install or move made this machine a client of an engine on a node", async () => {
    await writeConfig(`data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`);
    await ok("init");
    const header = "# Written by board engine install --on homelab (spec §4.5, §12.4).\n";
    await writeFile(
      join(configDir, "client.toml"),
      `${header}url = "http://100.64.0.5:7317"\ntoken_file = "~/.config/herdr-board/homelab.token"\n`,
    );
    const result = await board(["engine", "start"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("the engine runs on homelab");
    expect(result.err).toContain("remove url from");
    expect(runtime.callsOf("start")).toHaveLength(0);

    // Pointed back here (or written by hand), it starts.
    await writeFile(join(configDir, "client.toml"), `${header}url = "http://127.0.0.1:${port}"\n`);
    expect((await board(["engine", "start"])).code).toBe(0);
    // Nor is this machine's own name refused (a bind of 0.0.0.0 doesn't name it).
    await writeFile(
      join(configDir, "client.toml"),
      `${header}url = "http://${hostname()}.tailnet.example:${port}"\n`,
    );
    const own = await board(["engine", "start"]);
    expect(own.err).toBe("");
    expect(own.out).toContain("already running");
  });

  test("a relative --bin is taken from the folder the command runs in", async () => {
    await writeConfig(`data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`);
    const program = join(home, "checkout", "scripts", "engine");
    runtime.program(program, { start: (t) => void t.print("from the checkout").exit(3) });
    const result = await board(["engine", "start", "--bin", "./scripts/engine"], {
      cwd: join(home, "checkout"),
    });
    expect(runtime.callsOf("start")[0]?.argv).toEqual([program]);
    expect(result.err).toContain("from the checkout");
    // A bare name stays a name for the PATH.
    runtime.program("my-engine", { start: (t) => void t.exit(1) });
    await board(["engine", "start", "--bin", "my-engine"]);
    expect(runtime.callsOf("start")[1]?.argv).toEqual(["my-engine"]);
  });

  test("--bin names the engine program", async () => {
    await writeConfig(`data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`);
    runtime.program("/opt/board-engine", { start: (t) => void t.print("custom").exit(3) });
    const result = await board(["engine", "start", "--bin", "/opt/board-engine"]);
    expect(runtime.callsOf("start")[0]?.argv).toEqual(["/opt/board-engine"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("ended with exit code 3");
    expect(result.err).toContain("custom");
  });

  test("an engine that ends at start-up is reported with its output", async () => {
    await writeConfig(`data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`);
    engineFails = "board-engine: another engine is using this data folder";
    const result = await board(["engine", "start"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("ended with exit code 1");
    expect(result.err).toContain("another engine is using this data folder");
  });

  // Each combination the bind rules refuse (§13.1), refused before a terminal starts.
  const refused: [string, string, string][] = [
    ["a public address", 'bind = "8.8.8.8:7317"\n', "public"],
    ["the unspecified address", 'bind = "0.0.0.0:7317"\n', "public"],
    ["a host name", 'bind = "example.com:7317"\n', "IP address"],
    ["plain HTTP on a private address", 'bind = "192.168.1.5:7317"\n', "plain HTTP"],
    [
      "plain HTTP on a public address allowed by allow_public_bind",
      'bind = "8.8.8.8:7317"\nallow_public_bind = true\n',
      "plain HTTP",
    ],
    [
      "TLS files that can't be read",
      'bind = "192.168.1.5:7317"\ntls_cert = "~/missing.crt"\ntls_key = "~/missing.key"\n',
      "missing.crt",
    ],
    ["only tls_cert", 'tls_cert = "~/engine.crt"\n', "tls_cert and tls_key"],
  ];
  for (const [what, config, message] of refused) {
    test(`refuses ${what}`, async () => {
      await writeConfig(`data_dir = "~/data"\n${config}`);
      const result = await board(["engine", "start"]);
      expect(result.code).toBe(1);
      expect(result.err.toLowerCase()).toContain(message.toLowerCase());
      expect(runtime.callsOf("start")).toHaveLength(0);
    });
  }

  test("the engine refuses the same settings if started without the check", async () => {
    // As `board-engine` would, given a config the CLI didn't see.
    await writeConfig(`data_dir = "~/data"\nbind = "192.168.1.5:7317"\n`);
    await expect(startEngine({ home, configDir, runtime: () => runtime })).rejects.toThrow(
      /plain HTTP/,
    );
  });
});

describe("board engine status", () => {
  test("reports the terminal and the engine's health", async () => {
    await initAndStart();
    const status = await okJson<{
      terminal: { address: string; state: string };
      engine: Health;
    }>("engine", "status");
    expect(status.terminal.state).toBe("live");
    expect(status.engine.status).toBe("ok");
    expect(await ok("engine", "status")).toMatch(/^Terminal: t\d+, live\nEngine: ok at http/);
  });

  test("a reachable worker that isn't ready reads as not ready, not unreachable", async () => {
    runtime.onExec((_node, argv) =>
      argv[3] === READINESS_CHECK ? { stdout: "problem=board_missing\n" } : {},
    );
    await initAndStart();
    await engine?.nodes.check();
    const said = await board(["engine", "status"]);
    expect(said.out).toContain("node self not ready: board isn't on the PATH");
    expect(said.out).not.toContain("unreachable");
  });

  test("says so when no engine runs, and exits with 1", async () => {
    await writeConfig(`data_dir = "~/data"\nbind = "127.0.0.1:${port}"\n`);
    await writeFile(join(configDir, "client.toml"), `url = "http://127.0.0.1:${port}"\n`);
    await writeFile(join(configDir, "token"), "t\n", { mode: 0o600 });
    const result = await board(["engine", "status"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain(
      "Terminal: none on this machine (start it with: board engine start)",
    );
    expect(result.out).not.toContain("client");
    expect(result.out).toContain("Engine: not answering");
    const json = JSON.parse((await board(["--json", "engine", "status"])).out);
    expect(json).toMatchObject({ terminal: null, client_of: null });
  });

  test("on a client of an engine on a node, says where the engine runs", async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "client.toml"),
      "# Written by board engine install --on homelab (spec §4.5, §12.4).\n" +
        'url = "http://100.64.0.5:7317"\ntoken_file = "~/.config/herdr-board/homelab.token"\n',
    );
    await writeFile(join(configDir, "homelab.token"), "t\n", { mode: 0o600 });
    const health = {
      status: "ok",
      version: "1.2.3",
      started_at: "2026-12-09T10:00:00Z",
      node_reachability: "pending",
      problems: {
        invalid_files: [],
        unreachable_nodes: [],
        stopped_parts: [{ part: "scheduler", message: "disk full" }],
      },
    };
    const answers = (async (url: string) => {
      expect(url).toBe("http://100.64.0.5:7317/v1/health");
      return Response.json(health);
    }) as unknown as typeof fetch;
    // With herdr-core here or without it.
    const noHc = () => {
      throw new RuntimeError("hc_missing", "can't run hc: ENOENT", "install herdr-core");
    };
    for (const options of [{}, { runtime: noHc }]) {
      const result = await board(["engine", "status"], { fetch: answers, ...options });
      expect(result.code).toBe(0);
      expect(result.out).toContain(
        "Terminal: none here; the engine runs on homelab and this machine is its client",
      );
      expect(result.out).not.toContain("board engine start");
      expect(result.out).toContain("Engine: ok at http://100.64.0.5:7317, version 1.2.3");
      expect(result.out).toContain(
        "the engine's scheduler didn't start (it keeps trying): disk full",
      );
      const json = JSON.parse(
        (await board(["--json", "engine", "status"], { fetch: answers, ...options })).out,
      );
      expect(json).toMatchObject({ terminal: null, terminal_error: null, engine_node: "homelab" });
    }
  });

  test("on a client of an engine elsewhere, says it is a client of the engine at its URL", async () => {
    // client.toml written by hand, pointing at an SSH tunnel to a control
    // machine that isn't one of this machine's nodes.
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "client.toml"), 'url = "http://127.0.0.1:17317"\n');
    await writeFile(join(configDir, "token"), "t\n", { mode: 0o600 });
    const health = {
      status: "ok",
      version: "1.2.3",
      started_at: "2026-12-09T10:00:00Z",
      node_reachability: "unknown",
      nodes_checked_at: null,
      problems: { invalid_files: [], unreachable_nodes: [] },
    };
    const answers = (async (url: string) => {
      expect(url).toBe("http://127.0.0.1:17317/v1/health");
      return Response.json(health);
    }) as unknown as typeof fetch;
    const noHc = () => {
      throw new RuntimeError("hc_missing", "can't run hc: ENOENT", "install herdr-core");
    };
    for (const options of [{}, { runtime: noHc }]) {
      const result = await board(["engine", "status"], { fetch: answers, ...options });
      expect(result.code).toBe(0);
      expect(result.out).toContain(
        "Terminal: none here; this machine is a client of the engine at http://127.0.0.1:17317",
      );
      expect(result.out).not.toContain("board engine start");
      expect(result.out).not.toContain("Terminal: unknown");
      expect(result.out).toContain("Engine: ok at http://127.0.0.1:17317, version 1.2.3");
      const json = JSON.parse(
        (await board(["--json", "engine", "status"], { fetch: answers, ...options })).out,
      );
      expect(json).toMatchObject({
        terminal: null,
        terminal_error: null,
        engine_node: null,
        client_of: "http://127.0.0.1:17317",
      });
    }
    // herdr-core here but failing: probably a client, and the error stays.
    const hcFails = () => {
      throw new RuntimeError("unavailable", "herdr-core went away");
    };
    const result = await board(["engine", "status"], { fetch: answers, runtime: hcFails });
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "Terminal: unknown (herdr-core went away); this machine is probably a client of the " +
        "engine at http://127.0.0.1:17317",
    );
    const json = JSON.parse(
      (await board(["--json", "engine", "status"], { fetch: answers, runtime: hcFails })).out,
    );
    expect(json).toMatchObject({
      terminal_error: "herdr-core went away",
      client_of: "http://127.0.0.1:17317",
    });
  });

  test("on the engine's own machine with hc failing, doesn't call it a client", async () => {
    await initAndStart();
    const hcFails = () => {
      throw new RuntimeError("unavailable", "herdr-core went away");
    };
    const result = await board(["engine", "status"], { runtime: hcFails });
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      `Terminal: unknown (herdr-core went away); an engine on this machine holds the data ` +
        `folder ${join(home, "data")}`,
    );
    expect(result.out).not.toContain("client");
    expect(result.out).toContain(`Engine: ok at http://127.0.0.1:${port}`);
    const json = JSON.parse(
      (await board(["--json", "engine", "status"], { runtime: hcFails })).out,
    );
    expect(json).toMatchObject({
      terminal: null,
      terminal_error: "herdr-core went away",
      client_of: null,
    });
  });

  test("on the engine's own machine outside herdr-core, doesn't call it a client", async () => {
    await initAndStart();
    // A runtime in which no board-engine terminal runs, as for an engine
    // started by hand.
    const elsewhere = new FakeRuntime();
    const result = await board(["engine", "status"], { runtime: () => elsewhere });
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "Terminal: none; an engine on this machine runs outside herdr-core (it holds the data " +
        `folder ${join(home, "data")})`,
    );
    expect(result.out).not.toContain("client");
    expect(result.out).not.toContain("board engine start");
  });
});

describe("reaching the engine", () => {
  test("BOARD_URL and BOARD_TOKEN win over client.toml", async () => {
    await initAndStart();
    await writeFile(join(configDir, "client.toml"), 'url = "http://127.0.0.1:1"\n');
    const token = (await readFile(join(configDir, "token"), "utf8")).trim();
    const result = await board(["inbox"], {
      env: { BOARD_URL: `http://127.0.0.1:${port}/`, BOARD_TOKEN: token },
    });
    expect(result).toMatchObject({ code: 0, out: "Inbox is empty" });
    const wrong = await board(["inbox"], {
      env: { BOARD_URL: `http://127.0.0.1:${port}`, BOARD_TOKEN: "nope" },
    });
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain("unauthorized");
  });

  test("a missing token file and an engine that isn't running say what to do", async () => {
    const missing = await board(["inbox"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("board engine start");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "token"), "t\n");
    await writeFile(join(configDir, "client.toml"), `url = "http://127.0.0.1:${port}"\n`);
    const down = await board(["ticket", "list", "x"]);
    expect(down.code).toBe(1);
    expect(down.err).toContain(`can't reach the engine at http://127.0.0.1:${port}`);
  });

  test("an invalid client.toml names the file", async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "client.toml"), 'url = "http://host:1/v1"\n');
    const result = await board(["inbox"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("client.toml: url");
  });
});

describe("global flags", () => {
  test("--json, --help and -h are options only before -- and not as an option's value", () => {
    expect(globalFlags(["--json", "ticket", "show", "K"])).toEqual({
      rest: ["ticket", "show", "K"],
      json: true,
      help: false,
    });
    expect(globalFlags(["ticket", "new", "p", "--title", "-h", "--json"])).toEqual({
      rest: ["ticket", "new", "p", "--title", "-h"],
      json: true,
      help: false,
    });
    expect(globalFlags(["ticket", "edit", "K", "--body", "--json"])).toEqual({
      rest: ["ticket", "edit", "K", "--body", "--json"],
      json: false,
      help: false,
    });
    expect(globalFlags(["ticket", "edit", "K", "--title=x", "-h"]).help).toBe(true);
    expect(globalFlags(["ticket", "move", "--", "-h", "--json"])).toEqual({
      rest: ["ticket", "move", "--", "-h", "--json"],
      json: false,
      help: false,
    });
  });

  test("a title of -h and a body of --json reach the engine as text", async () => {
    await initAndStart();
    await ok("project", "add", "p", "--name", "P", "--key-prefix", "P", "--repo", "r");
    expect(await ok("ticket", "new", "p", "--title", "-h")).toBe("Created P-1 in todo");
    await ok("ticket", "edit", "P-1", "--body", "--json");
    const shown = await okJson<TicketDetail>("ticket", "show", "P-1");
    expect(shown.ticket).toMatchObject({ title: "-h", body: "--json" });
  });
});

describe("--body-file", () => {
  test("- reads the body from standard input, for ticket new and ticket edit", async () => {
    await initAndStart();
    await ok("project", "add", "p", "--name", "P", "--key-prefix", "P", "--repo", "r");
    const piped = (text: string): CliOptions => ({ stdin: async () => text });
    const created = await board(
      ["ticket", "new", "p", "--title", "Piped", "--body-file", "-"],
      piped("From a heredoc.\n"),
    );
    expect(created.code).toBe(0);
    expect((await okJson<TicketDetail>("ticket", "show", "P-1")).ticket.body).toBe(
      "From a heredoc.\n",
    );
    const edited = await board(
      ["ticket", "edit", "P-1", "--body-file=-"],
      piped("Edited from a pipe.\n"),
    );
    expect(edited.code).toBe(0);
    expect((await okJson<TicketDetail>("ticket", "show", "P-1")).ticket.body).toBe(
      "Edited from a pipe.\n",
    );
  });

  test("a path is read from the folder the command ran in", async () => {
    await initAndStart();
    await ok("project", "add", "p", "--name", "P", "--key-prefix", "P", "--repo", "r");
    await mkdir(join(home, "work"));
    await writeFile(join(home, "work", "body.md"), "From a file.\n");
    const created = await board(["ticket", "new", "p", "--title", "F", "--body-file", "body.md"], {
      cwd: join(home, "work"),
    });
    expect(created.code).toBe(0);
    expect((await okJson<TicketDetail>("ticket", "show", "P-1")).ticket.body).toBe(
      "From a file.\n",
    );
  });
});

describe("usage", () => {
  test("no command prints the usage; an unknown one exits with 2", async () => {
    expect((await board([])).out).toContain("Usage: board");
    const unknown = await board(["nope"]);
    expect(unknown.code).toBe(2);
    expect((await board(["ticket", "frobnicate"])).code).toBe(2);
    expect((await board(["ticket", "new", "scratch", "--bogus"])).err).toContain("--bogus");
    expect((await board(["ticket", "new", "scratch"])).err).toContain("--title is required");
  });

  test("--help prints a command's usage", async () => {
    const help = await board(["ticket", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toStartWith("Usage: board ticket new");
  });

  test("workflow validate --file checks a file without the engine", async () => {
    await mkdir(configDir, { recursive: true });
    const file = join(home, "workflow.toml");
    await writeFile(file, '[[states]]\nid = "only"\nname = "Only"\ncategory = "active"\n');
    const invalid = await board(["workflow", "validate", "scratch", "--file", file]);
    expect(invalid.code).toBe(1);
    expect(invalid.out).toContain("The workflow of scratch is invalid");
    await writeFile(file, "");
    expect(await ok("workflow", "validate", "scratch", "--file", file)).toBe(
      "The workflow of scratch is valid",
    );
  });
});
