/**
 * End to end (M5.5): the engine as `board-engine` starts it, with the fake
 * runtime in place of herdr-core. The dispatcher picks a refined ticket,
 * prepares its checkout, starts the agent without a parent and with the
 * run's labels (§7.6, D22); the agent runs `board submit` with its run
 * token, and the ticket goes to Agent review.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main as board } from "../../packages/cli/main.ts";
import { plainGit } from "../../packages/engine/dispatch/git.ts";
import { defaultConfigDir, type Engine, startEngine } from "../../packages/engine/main.ts";
import type { Topology } from "../../packages/engine/nodes/topology.ts";
import { removeDir, tempDir } from "../../packages/engine/store/test-support.test-helpers.ts";
import { type FakeCall, FakeRuntime, type FakeTerminal } from "./runtime.ts";

const TICKET = `---
key: DASH-1
type: task
title: Add a health check
status: refined
created: 2026-11-30T10:00:00Z
updated: 2026-11-30T10:00:00Z
---
## Description

Add \`GET /health\`.
`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Setup {
  engine: Engine;
  runtime: FakeRuntime;
  humanToken: string;
}

/**
 * A home folder with a config (control node `self`, worker `gpu-box`), a
 * project with one refined ticket, and the engine started on it with a fake
 * runtime whose `exec` plays the worker's git.
 */
async function setup(commits: number, programs: (runtime: FakeRuntime) => void): Promise<Setup> {
  const home = await tempDir();
  cleanups.push(() => removeDir(home));
  const configDir = defaultConfigDir(home);
  await mkdir(configDir, { recursive: true });
  // The fake worker runs here, so its agents reach the engine on loopback,
  // which a real worker can't (§7.6): the port is chosen first, for engine_url.
  const port = freePort();
  await writeFile(
    join(configDir, "config.toml"),
    [
      'data_dir = "~/data"',
      'default_node = "gpu-box"',
      "[agents.implementer]",
      'argv = ["fake-agent", "--model", "x"]',
      "[nodes.self]",
      'roles = ["control"]',
      '[nodes."gpu-box"]',
      'roles = ["worker"]',
      `engine_url = "http://127.0.0.1:${port}"`,
      "",
    ].join("\n"),
  );
  const project = join(home, "data/projects/dash");
  await mkdir(join(project, "tickets"), { recursive: true });
  await writeFile(
    join(project, "project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
  );
  await writeFile(join(project, "tickets/DASH-1.md"), TICKET);

  let runtime: FakeRuntime | undefined;
  const engine = await startEngine({
    update: false,
    home,
    configDir,
    bind: `127.0.0.1:${port}`,
    runtime: (topology: Topology) => {
      runtime = new FakeRuntime({ topology }).onExec((_node, argv) => {
        const line = plainGit(argv).join(" ");
        if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
        if (argv[0] === "test") return { code: 0 };
        if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
        if (line.includes("rev-parse --verify")) return { code: 1 };
        if (line.includes("rev-list --count")) return { stdout: `${commits}\n` };
        return {};
      });
      programs(runtime);
      return runtime;
    },
  });
  cleanups.push(() => engine.stop());
  const humanToken = (await readFile(join(configDir, "token"), "utf8")).trim();
  return { engine, runtime: runtime as FakeRuntime, humanToken };
}

/**
 * A fake agent that runs the real `board submit` from inside its terminal.
 * It reports itself idle, which the tracker takes as the run's end (§7.8),
 * only once the test calls `release()`, so the test can look at the run
 * between the submission and the end.
 */
function agentSubmitting(runtime: FakeRuntime, summary: string) {
  const output: string[] = [];
  let submit: (code: number) => void = () => {};
  const submitted = new Promise<number>((resolve) => {
    submit = resolve;
  });
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  runtime.program("fake-agent", {
    async start(agent: FakeTerminal) {
      agent.status("working", { app: "fake-agent" });
      const code = await board(["submit", agent.env.BOARD_TICKET as string, "--summary", summary], {
        // BOARD_URL and BOARD_TOKEN come from the run; no config is read.
        env: agent.env,
        home: "/nonexistent",
        configDir: "/nonexistent/.config/herdr-board",
        out: (text) => output.push(text),
        err: (text) => output.push(text),
      });
      submit(code);
      await released;
      agent.status("idle", { app: "fake-agent" });
      exit(code);
    },
  });
  return { output, submitted, release: () => release(), exited };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

test("the dispatcher takes a refined ticket to Agent review through board submit", async () => {
  const agents: ReturnType<typeof agentSubmitting>[] = [];
  const { engine, runtime } = await setup(2, (r) => {
    agents.push(agentSubmitting(r, "Added GET /health"));
  });
  const [agent] = agents;
  if (!agent) throw new Error("no agent");
  // The engine started the dispatcher; the first node check lets it start the run.
  // Not `runtime.settle()`: it would wait for the agent, which waits for the test.
  expect(await agent.submitted).toBe(0);
  const { store } = engine;

  expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");
  expect(agent.output).toEqual(["Submitted DASH-1: now agent_review (2 commits)"]);

  // The ticket's implementation run; its review run (M6.1) is review.e2e.test.ts's.
  const implementing = store.runs().filter((r) => r.kind === "implement");
  expect(implementing).toHaveLength(1);
  const run = implementing[0];
  if (!run) throw new Error("no run");
  expect(run).toMatchObject({
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t1",
    worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1",
    branch: "board/DASH-1",
    summary: "Added GET /health",
  });
  expect(run.submitted_at).toBeString();
  // The run stays unfinished until the tracker sees its agent idle (§7.8):
  // the agent holds that back until it is released below.
  expect(run.state).toBe("working");

  // The terminal: the profile's argv with the task, labels and environment (§7.6).
  const start = runtime.callsOf("start")[0] as Extract<FakeCall, { op: "start" }>;
  expect(start.node).toBe("gpu-box");
  expect(start.argv.slice(0, 3)).toEqual(["fake-agent", "--model", "x"]);
  expect(start.argv.at(-1)).toContain("board submit DASH-1");
  expect(start.options.cwd).toBe("/home/dev/.herdr-board/worktrees/dash/DASH-1");
  expect(start.options.labels).toEqual({
    "board.run": run.id,
    "board.ticket": "DASH-1",
    "board.project": "dash",
    "herdr.space": "board-dash",
    "herdr.tab": "DASH-1",
  });
  expect(start.options.env).toMatchObject({
    BOARD_URL: engine.server.url.origin,
    BOARD_TICKET: "DASH-1",
    BOARD_RUN: run.id,
  });
  const token = start.options.env?.BOARD_TOKEN as string;
  expect(token.length).toBeGreaterThan(20);
  expect(store.runOfToken(token)?.id).toBe(run.id);

  // The checkout came first, the commit count up to the branch's head last.
  const execs = runtime.callsOf("exec").map((c) => plainGit(c.argv).join(" "));
  expect(execs.some((l) => l.includes("worktree add --no-track -b board/DASH-1"))).toBe(true);
  const count =
    "git -C /home/dev/.herdr-board/worktrees/dash/DASH-1 rev-list --count origin/main..9e8d7b6";
  expect(execs.indexOf(count)).toBeGreaterThan(
    execs.findIndex((l) => l.includes("worktree add --no-track")),
  );

  // Both moves are the agent's (§6.2), committed as the run.
  await store.commit();
  const log = Bun.spawnSync(["git", "-C", store.dataDir, "log", "--format=%B"]).stdout.toString();
  expect(log).toContain(`agent:${run.id}`);

  // runs.jsonl keeps only the token's hash, readable by the engine's user only.
  const runsFile = join(store.dataDir, "runtime/runs.jsonl");
  expect((await stat(runsFile)).mode & 0o777).toBe(0o600);
  const runsText = await readFile(runsFile, "utf8");
  expect(runsText).not.toContain(token);
  expect(runsText).toContain(createHash("sha256").update(token).digest("hex"));

  // Once the agent is idle, the tracker ends the run as submitted (§7.8).
  agent.release();
  expect(await agent.exited).toBe(0);
  await waitFor(() => store.run(run.id)?.state === "submitted", "the run to end");
});

test("a submission without commits is refused and the ticket stays in progress", async () => {
  const agents: ReturnType<typeof agentSubmitting>[] = [];
  const { engine, runtime } = await setup(0, (r) => {
    agents.push(agentSubmitting(r, "Nothing to do"));
  });
  const [agent] = agents;
  if (!agent) throw new Error("no agent");
  expect(await agent.submitted).toBe(1);
  agent.release();
  expect(await agent.exited).toBe(1);
  await runtime.settle();
  expect(engine.store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
  expect(agent.output.join("\n")).toContain("no commits beyond the base");
  expect(engine.store.runs()[0]?.submitted_at).toBeUndefined();
});

test("the run token reads only its own ticket and can't act as the person", async () => {
  const { engine, runtime, humanToken } = await setup(1, (r) => {
    r.program("fake-agent", { start: (agent) => void agent.status("working") });
  });
  await waitFor(() => engine.store.runs()[0]?.state === "working", "the run");
  const token = runtime.callsOf("start")[0]?.options.env?.BOARD_TOKEN as string;
  const call = (path: string, init: RequestInit = {}, bearer = token) =>
    fetch(new URL(path, engine.server.url), {
      ...init,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    });

  expect((await call("/v1/tickets/DASH-1")).status).toBe(200);
  expect((await call("/v1/projects/dash")).status).toBe(200);
  const refused = await call("/v1/pulse");
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
    "run_token_refused",
  );
  const move = await call("/v1/tickets/DASH-1/transition", {
    method: "POST",
    body: JSON.stringify({ to: "done" }),
  });
  expect(move.status).toBe(403);
  // The person can't submit for the agent.
  const human = await call(
    "/v1/tickets/DASH-1/submit",
    { method: "POST", body: JSON.stringify({ summary: "x" }) },
    humanToken,
  );
  expect(human.status).toBe(403);
  expect(engine.store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
});

/** A TCP port that is free now. */
function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port as number;
  server.stop(true);
  return port;
}
