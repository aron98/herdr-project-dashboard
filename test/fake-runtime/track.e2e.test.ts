/**
 * End to end (M5.6): tracking runs (§7.8) with the engine as `board-engine`
 * starts it and the fake runtime in place of herdr-core. The engine is
 * stopped and started again during a run and recovers it; statuses map onto
 * runs and inbox items; the stop grace stops an idle agent; restart, cancel
 * and take over act on runs, through the API and `board run`; lost events
 * are reconciled.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main as board } from "../../packages/cli/main.ts";
import type { Run } from "../../packages/core/index.ts";
import { plainGit } from "../../packages/engine/dispatch/git.ts";
import { defaultConfigDir, type Engine, startEngine } from "../../packages/engine/main.ts";
import type { Topology } from "../../packages/engine/nodes/topology.ts";
import { removeDir, tempDir } from "../../packages/engine/store/test-support.test-helpers.ts";
import { FakeRuntime, type FakeTerminal } from "./runtime.ts";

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

interface Home {
  home: string;
  configDir: string;
  /** Made with the engine's topology on its first start, then kept across starts. */
  runtime: FakeRuntime;
  /** The engine's port, chosen up front for the worker's `engine_url`. */
  port: number;
}

/**
 * A home folder with a config (control node `self`, worker `gpu-box`) and a
 * project with refined tickets (`DASH-1` unless `tickets` names others; its
 * `max_agents` if given), and a fake runtime whose `exec` plays the
 * worker's git and whose agent reports `working` once it starts.
 */
async function makeHome(options: { maxAgents?: number; tickets?: string[] } = {}): Promise<Home> {
  const home = await tempDir();
  cleanups.push(() => removeDir(home));
  const configDir = defaultConfigDir(home);
  await mkdir(configDir, { recursive: true });
  const port = freePort();
  await writeFile(
    join(configDir, "config.toml"),
    [
      'data_dir = "~/data"',
      'default_node = "gpu-box"',
      "[agents.implementer]",
      'argv = ["fake-agent"]',
      "[nodes.self]",
      'roles = ["control"]',
      '[nodes."gpu-box"]',
      'roles = ["worker"]',
      // The fake worker runs here, so its agents reach the engine on loopback,
      // which a real worker can't (§7.6).
      `engine_url = "http://127.0.0.1:${port}"`,
      "",
    ].join("\n"),
  );
  const project = join(home, "data/projects/dash");
  await mkdir(join(project, "tickets"), { recursive: true });
  await writeFile(
    join(project, "project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n' +
      (options.maxAgents !== undefined ? `max_agents = ${options.maxAgents}\n` : ""),
  );
  for (const key of options.tickets ?? ["DASH-1"]) {
    await writeFile(
      join(project, `tickets/${key}.md`),
      TICKET.replace("key: DASH-1", `key: ${key}`),
    );
  }
  return { home, configDir, runtime: undefined as unknown as FakeRuntime, port };
}

function fakeRuntime(topology: Topology): FakeRuntime {
  return new FakeRuntime({ topology })
    .onExec((_node, argv) => {
      const line = plainGit(argv).join(" ");
      if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
      if (argv[0] === "test") return { code: 0 };
      if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
      if (line.includes("rev-parse --verify")) return { code: 1 };
      if (line.includes("rev-list --count")) return { stdout: "1\n" };
      return {};
    })
    .program("fake-agent", {
      start(agent: FakeTerminal) {
        agent.status("working", { app: "fake-agent" });
      },
    });
}

interface Running {
  engine: Engine;
  humanToken: string;
  stop(): Promise<void>;
}

/** Starts the engine on the home folder, with the home's (shared) fake runtime. */
async function start(h: Home, graceMs = 60_000, port = h.port): Promise<Running> {
  const engine = await startEngine({
    update: false,
    home: h.home,
    configDir: h.configDir,
    // Agents keep the engine's address (`BOARD_URL`): a restart binds it again.
    bind: `127.0.0.1:${port}`,
    runtime: (topology) => {
      // The fake keeps its terminals across engine starts, as herdr-core does.
      h.runtime ??= fakeRuntime(topology);
      return h.runtime;
    },
    tracker: { stopGraceMs: () => graceMs, reconnectMs: 10 },
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await engine.stop();
  };
  cleanups.push(stop);
  const humanToken = (await readFile(join(h.configDir, "token"), "utf8")).trim();
  return { engine, humanToken, stop };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

function onlyRun(engine: Engine): Run {
  const runs = engine.store.runs();
  if (runs.length !== 1) throw new Error(`expected one run, found ${runs.length}`);
  return runs[0] as Run;
}

/** Waits for the dispatcher's run to have its agent working; returns the agent's terminal. */
async function runningAgent(h: Home, r: Running): Promise<FakeTerminal> {
  await waitFor(() => r.engine.store.runs()[0]?.state === "working", "a working run");
  await h.runtime.settle();
  return h.runtime.terminal(onlyRun(r.engine).terminal as string);
}

async function inboxKinds(r: Running): Promise<string[]> {
  const response = await api(r, "GET", "/v1/inbox");
  const body = (await response.json()) as { items: { kind: string }[] };
  return body.items.map((i) => i.kind);
}

function api(r: Running, method: string, path: string): Promise<Response> {
  return fetch(new URL(path, r.engine.server.url), {
    method,
    headers: { authorization: `Bearer ${r.humanToken}` },
  });
}

async function submitFrom(agent: FakeTerminal): Promise<number> {
  return board(["submit", agent.env.BOARD_TICKET as string, "--summary", "Added GET /health"], {
    env: agent.env,
    home: "/nonexistent",
    configDir: "/nonexistent/.config/herdr-board",
    out: () => {},
    err: () => {},
  });
}

test("an engine stopped and started again during a run recovers it", async () => {
  const h = await makeHome();
  const first = await start(h);
  const agent = await runningAgent(h, first);
  const runId = onlyRun(first.engine).id;

  // The engine goes away; the agent (without a parent, D22) keeps working.
  await first.stop();
  agent.status("blocked", { kind: "question" });
  agent.status("working");

  const second = await start(h, 60_000, first.engine.server.port);
  expect(second.engine.store.run(runId)?.state).toBe("working");
  // A subscription per project, with a snapshot; the run was matched by its label.
  expect(h.runtime.callsOf("list").some((c) => c.labels["board.project"] === "dash")).toBe(true);

  // The recovered run is followed: blocked, then working again.
  agent.status("blocked", { kind: "question" });
  await waitFor(() => second.engine.store.run(runId)?.state === "blocked", "blocked");
  expect(await inboxKinds(second)).toContain("agent_blocked");
  agent.status("working");
  await waitFor(() => second.engine.store.run(runId)?.state === "working", "working again");
  expect(await inboxKinds(second)).not.toContain("agent_blocked");

  // Its run token still works after the restart: it submits, then goes idle.
  expect(await submitFrom(agent)).toBe(0);
  expect(second.engine.store.run(runId)?.state).toBe("working");
  agent.status("idle");
  await waitFor(() => second.engine.store.run(runId)?.state === "submitted", "submitted");
  const run = second.engine.store.run(runId);
  expect(run?.ended_at).not.toBeNull();
  expect(second.engine.store.ticket("dash", "DASH-1")?.status).toBe("agent_review");
  // No second implementation run was started for the ticket (its review run may be).
  expect(second.engine.store.runs().filter((r) => r.kind === "implement")).toHaveLength(1);
});

test("a run whose terminal ended while the engine was stopped fails at start-up", async () => {
  const h = await makeHome();
  const first = await start(h);
  const agent = await runningAgent(h, first);
  await first.stop();
  agent.exit(3);

  const second = await start(h);
  const run = onlyRun(second.engine);
  expect(run.state).toBe("failed");
  expect(run.error).toBe("the agent's terminal ended without a submission (exit code 3)");
  // The ticket stays in progress; the inbox shows the stopped agent.
  expect(second.engine.store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
  expect(await inboxKinds(second)).toContain("agent_stopped");
});

test("a run whose terminal is gone, or whose start was cut short, fails at start-up", async () => {
  const h = await makeHome();
  const first = await start(h);
  await runningAgent(h, first);
  const run = onlyRun(first.engine);
  await first.stop();
  // A start cut short before `hc run` (an engine crash): no terminal.
  const { Store } = await import("../../packages/engine/store/store.ts");
  const store = await Store.open({ dataDir: join(h.home, "data"), watch: false });
  await store.writeRun({
    ...run,
    id: "r_000000000001",
    terminal: null,
    worktree: null,
    branch: null,
    state: "starting",
    started_at: new Date(Date.now() - 1000).toISOString(),
  });
  await store.close();
  // The run's terminal is no longer found by its label.
  const gone = h.runtime.allTerminals()[0] as FakeTerminal;
  gone.labels({ "board.run": "r_elsewhere" });

  const second = await start(h);
  expect(second.engine.store.run(run.id)?.state).toBe("failed");
  expect(second.engine.store.run(run.id)?.error).toContain("its terminal is gone");
  expect(second.engine.store.run("r_000000000001")?.state).toBe("failed");
});

test("an agent idle without a submission is stopped after the stop grace, and can be restarted", async () => {
  const h = await makeHome();
  const r = await start(h, 50);
  const agent = await runningAgent(h, r);
  const first = onlyRun(r.engine);

  // Idle, then working again within the grace: still working.
  agent.status("idle");
  await h.runtime.settle();
  agent.status("working");
  await Bun.sleep(80);
  expect(r.engine.store.run(first.id)?.state).toBe("working");

  agent.status("idle");
  await waitFor(() => r.engine.store.run(first.id)?.state === "stopped", "stopped");
  expect(await inboxKinds(r)).toContain("agent_stopped");
  expect(r.engine.store.ticket("dash", "DASH-1")?.status).toBe("in_progress");

  // Restart from the inbox: the old terminal ends, a new run starts in place.
  const response = await api(r, "POST", `/v1/runs/${first.id}/restart`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { run: Run; previous: Run };
  expect(body.previous.state).toBe("stopped");
  expect(body.run.id).not.toBe(first.id);
  expect(body.run.node).toBe("gpu-box");
  expect(body.run.worktree).toBe(first.worktree);
  expect(h.runtime.callsOf("kill").map((c) => c.terminal)).toEqual([first.terminal as string]);
  await waitFor(() => r.engine.store.run(body.run.id)?.state === "working", "the new run");
  expect(r.engine.store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
  expect(await inboxKinds(r)).not.toContain("agent_stopped");
  // The killed terminal doesn't change the stopped run.
  await h.runtime.settle();
  expect(r.engine.store.run(first.id)?.state).toBe("stopped");

  const runs = await api(r, "GET", "/v1/tickets/DASH-1/runs");
  expect(((await runs.json()) as { runs: Run[] }).runs.map((x) => x.id)).toEqual([
    first.id,
    body.run.id,
  ]);
});

test("submitting while idle submits at once", async () => {
  const h = await makeHome();
  const r = await start(h);
  const agent = await runningAgent(h, r);
  const run = onlyRun(r.engine);
  agent.status("idle");
  await h.runtime.settle();
  expect(await submitFrom(agent)).toBe(0);
  await waitFor(() => r.engine.store.run(run.id)?.state === "submitted", "submitted");
});

test("cancelling a running run ends its agent; the ticket stays", async () => {
  const h = await makeHome();
  const r = await start(h);
  const agent = await runningAgent(h, r);
  const run = onlyRun(r.engine);
  const response = await api(r, "POST", `/v1/runs/${run.id}/cancel`);
  expect(response.status).toBe(200);
  expect(((await response.json()) as { run: Run }).run.state).toBe("cancelled");
  expect(agent.live).toBe(false);
  await h.runtime.settle();
  expect(r.engine.store.run(run.id)?.state).toBe("cancelled");
  expect(r.engine.store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
  expect((await api(r, "POST", `/v1/runs/${run.id}/cancel`)).status).toBe(409);
});

test("a stopped run is cancelled, which resolves its inbox item", async () => {
  const h = await makeHome();
  const r = await start(h, 10);
  const agent = await runningAgent(h, r);
  const run = onlyRun(r.engine);
  agent.status("idle");
  await waitFor(() => r.engine.store.run(run.id)?.state === "stopped", "stopped");
  const response = await api(r, "POST", `/v1/runs/${run.id}/cancel`);
  expect(((await response.json()) as { run: Run }).run.state).toBe("cancelled");
  expect(await inboxKinds(r)).not.toContain("agent_stopped");
});

test("board run restarts, takes over and cancels through the engine, and says why it can't", async () => {
  const h = await makeHome();
  const r = await start(h, 10);
  const agent = await runningAgent(h, r);
  const first = onlyRun(r.engine);
  agent.status("idle");
  await waitFor(() => r.engine.store.run(first.id)?.state === "stopped", "stopped");

  const cli = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await board(argv, {
      env: { BOARD_URL: r.engine.server.url.toString(), BOARD_TOKEN: r.humanToken },
      home: "/nonexistent",
      configDir: "/nonexistent/.config/herdr-board",
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  // The key stands for the ticket's latest implementation run.
  const restarted = await cli("run", "restart", "DASH-1");
  expect(restarted).toMatchObject({ code: 0, err: "" });
  const second = r.engine.store.runs().find((x) => x.id !== first.id) as Run;
  expect(restarted.out).toBe(`Restarted DASH-1: a new run ${second.id} started on gpu-box.`);
  await waitFor(() => r.engine.store.run(second.id)?.state === "working", "the new run");

  // The first run, by its id, is no longer the latest: refused, with the reason and code.
  const stale = await cli("run", "restart", first.id);
  expect(stale.code).toBe(1);
  expect(stale.err).toContain(
    `Couldn't restart run ${first.id}: it is no longer the ticket's latest run.`,
  );
  expect(stale.err).toContain("(not_latest)");
  expect(r.engine.store.runs()).toHaveLength(2);

  // Take over, with --json: the agent ends; the ticket is the person's.
  const taken = await cli("--json", "run", "take-over", "DASH-1");
  expect(taken.code).toBe(0);
  expect(JSON.parse(taken.out)).toMatchObject({
    run: { id: second.id, state: "cancelled" },
    ticket: { key: "DASH-1", status: "refined", agent: "never" },
  });
  const terminal = r.engine.store.run(second.id)?.terminal;
  if (typeof terminal !== "string") throw new Error("the new run has no terminal");
  expect(h.runtime.terminal(terminal).live).toBe(false);

  // Cancelling the run it left cancelled is refused.
  const again = await cli("run", "cancel", "DASH-1");
  expect(again.code).toBe(1);
  expect(again.err).toContain("Couldn't cancel the run of DASH-1: the run is already over.");
  expect(again.err).toContain("(not_cancellable)");
});

test("taking over moves the ticket back to Refined for the person", async () => {
  const h = await makeHome();
  const r = await start(h);
  const agent = await runningAgent(h, r);
  const run = onlyRun(r.engine);
  agent.exit(1);
  await waitFor(() => r.engine.store.run(run.id)?.state === "failed", "failed");
  const response = await api(r, "POST", `/v1/runs/${run.id}/take-over`);
  expect(response.status).toBe(200);
  const ticket = r.engine.store.ticket("dash", "DASH-1");
  expect(ticket?.status).toBe("refined");
  expect(ticket?.agent).toBe("never");
  expect(await inboxKinds(r)).not.toContain("agent_stopped");
  // No agent picks it up again.
  await r.engine.dispatcher.pass();
  expect(r.engine.store.runs()).toHaveLength(1);
});

test("a stopped run's agent, left resting by a take over, ends when the next run starts there", async () => {
  const h = await makeHome();
  const r = await start(h, 10);
  const agent = await runningAgent(h, r);
  const first = onlyRun(r.engine);
  agent.status("idle");
  await waitFor(() => r.engine.store.run(first.id)?.state === "stopped", "stopped");
  expect((await api(r, "POST", `/v1/runs/${first.id}/take-over`)).status).toBe(200);
  // Its terminal is left for the person to read (§7.8): the agent still rests.
  expect(agent.live).toBe(true);
  expect(h.runtime.callsOf("kill")).toEqual([]);

  // The person lets agents have the ticket again; the next run starts in its worktree.
  await r.engine.store.updateTicket(
    "dash",
    "DASH-1",
    (t) => {
      const { agent: _agent, ...rest } = t;
      return rest;
    },
    "human",
  );
  await r.engine.dispatcher.pass();
  const next = r.engine.store.runs().find((x) => x.id !== first.id);
  expect(next?.worktree).toBe(first.worktree);
  expect(agent.live).toBe(false);
  expect(h.runtime.callsOf("kill").map((c) => c.terminal)).toEqual([first.terminal as string]);
  await waitFor(() => r.engine.store.run(next?.id as string)?.state === "working", "the next run");
});

test("a resting agent's address, reused by an unrelated terminal, isn't killed when the next run starts", async () => {
  const h = await makeHome();
  const r = await start(h, 10);
  const agent = await runningAgent(h, r);
  const first = onlyRun(r.engine);
  agent.status("idle");
  await waitFor(() => r.engine.store.run(first.id)?.state === "stopped", "stopped");
  expect((await api(r, "POST", `/v1/runs/${first.id}/take-over`)).status).toBe(200);
  // The person ends the agent; its address is later given to someone else's terminal.
  agent.exit(0);
  const unrelated = await h.runtime.start("gpu-box", ["bash"], { labels: { owner: "person" } });
  await r.engine.store.updateRun(first.id, (run) => ({ ...run, terminal: unrelated.address }));

  await r.engine.store.updateTicket(
    "dash",
    "DASH-1",
    (t) => {
      const { agent: _agent, ...rest } = t;
      return rest;
    },
    "human",
  );
  await r.engine.dispatcher.pass();
  const next = r.engine.store.runs().find((x) => x.id !== first.id);
  await waitFor(() => r.engine.store.run(next?.id as string)?.state === "working", "the next run");
  expect(h.runtime.terminal(unrelated.address).live).toBe(true);
  expect(h.runtime.callsOf("kill")).toEqual([]);
});

test("a removed project's unfinished runs don't count against the node's max_agents", async () => {
  const h = await makeHome();
  const config = join(h.configDir, "config.toml");
  // The worker takes one agent at a time.
  await writeFile(config, `${await readFile(config, "utf8")}max_agents = 1\n`);
  // A second project, whose ticket isn't ready yet.
  const web = join(h.home, "data/projects/web");
  await mkdir(join(web, "tickets"), { recursive: true });
  await writeFile(
    join(web, "project.toml"),
    'name = "Web"\nkey_prefix = "WEB"\nrepo = "git@example.com:example/web.git"\nbase_branch = "main"\n',
  );
  const r = await start(h);
  await runningAgent(h, r);
  const old = onlyRun(r.engine);

  // DASH is removed while its run is under way; WEB gets a ready ticket.
  const dash = join(h.home, "data/projects/dash");
  await removeDir(dash);
  await r.engine.store.processEdits([join(dash, "project.toml"), join(dash, "tickets/DASH-1.md")]);
  expect(r.engine.store.project("dash")).toBeUndefined();
  await r.engine.store.createTicket(
    "web",
    (key) =>
      ({
        key,
        type: "task",
        title: "Add a page",
        status: "refined",
        created: "2026-11-30T10:00:00Z",
        updated: "2026-11-30T10:00:00Z",
        body: "",
      }) as never,
    "human",
  );

  // The removed project's run keeps its state (§7.8), but takes no place.
  expect(r.engine.store.run(old.id)?.state).toBe("working");
  await r.engine.dispatcher.pass();
  await waitFor(
    () => r.engine.store.runs().some((x) => x.project === "web" && x.state === "working"),
    "WEB's run",
  );
});

test("changes lost while herdr-core restarted are reconciled", async () => {
  const h = await makeHome();
  const r = await start(h);
  const agent = await runningAgent(h, r);
  const run = onlyRun(r.engine);
  h.runtime.restartCore();
  // While the engine isn't subscribed, the agent asks something.
  agent.status("blocked", { kind: "permission" });
  await waitFor(() => r.engine.store.run(run.id)?.state === "blocked", "blocked after reconnect");
  const subscriptions = h.runtime
    .callsOf("events")
    .filter((c) => c.filter.labels?.["board.project"]);
  expect(subscriptions.length).toBeGreaterThanOrEqual(2);
  expect(subscriptions.at(-1)?.filter.cursor).toBeDefined();
});

test("a run on an unreachable worker is left alone until the worker is back", async () => {
  const h = await makeHome();
  const r = await start(h);
  const agent = await runningAgent(h, r);
  const run = onlyRun(r.engine);
  h.runtime.machine("gpu-box", "unreachable", "timeout");
  h.runtime.missed();
  await h.runtime.settle();
  await r.engine.tracker.idle();
  expect(r.engine.store.run(run.id)?.state).toBe("working");
  agent.exit(0);
  h.runtime.machine("gpu-box", "connected");
  await waitFor(() => r.engine.store.run(run.id)?.state === "failed", "failed after reconnect");
});

test("two restarts of a run at once start one new run (a double click)", async () => {
  const h = await makeHome();
  const r = await start(h);
  const agent = await runningAgent(h, r);
  const run = onlyRun(r.engine);
  agent.exit(1);
  await waitFor(() => r.engine.store.run(run.id)?.state === "failed", "failed");
  const responses = await Promise.all([
    api(r, "POST", `/v1/runs/${run.id}/restart`),
    api(r, "POST", `/v1/runs/${run.id}/restart`),
  ]);
  expect(responses.map((x) => x.status).sort()).toEqual([200, 409]);
  const refused = responses.find((x) => x.status === 409) as Response;
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("not_latest");
  const unfinished = r.engine.store
    .runs()
    .filter((x) => x.ticket === "DASH-1" && ["starting", "working", "blocked"].includes(x.state));
  expect(unfinished).toHaveLength(1);
  expect(r.engine.store.runs()).toHaveLength(2);
});

/**
 * A home with `max_agents = 1`, `DASH-1` running and failed, and `DASH-2`
 * refined with `agent: never`, so nothing else wants the slot yet.
 */
async function failedWithAWaitingTicket(): Promise<{ h: Home; r: Running; failed: Run }> {
  const h = await makeHome({ maxAgents: 1, tickets: ["DASH-1", "DASH-2"] });
  const waiting = join(h.home, "data/projects/dash/tickets/DASH-2.md");
  await writeFile(
    waiting,
    (await readFile(waiting, "utf8")).replace("status:", "agent: never\nstatus:"),
  );
  const r = await start(h);
  const agent = await runningAgent(h, r);
  const failed = onlyRun(r.engine);
  expect(failed.ticket).toBe("DASH-1");
  agent.exit(1);
  await waitFor(() => r.engine.store.run(failed.id)?.state === "failed", "failed");
  await r.engine.dispatcher.pass();
  expect(r.engine.store.runs()).toHaveLength(1);
  return { h, r, failed: r.engine.store.run(failed.id) as Run };
}

/** Lets an agent pick up `DASH-2`; the change starts a dispatcher pass at once. */
async function release(r: Running): Promise<void> {
  await r.engine.store.updateTicket(
    "dash",
    "DASH-2",
    ({ agent: _agent, ...ticket }) => ticket,
    "human",
  );
}

function unfinished(r: Running): Run[] {
  return r.engine.store.runs().filter((x) => ["starting", "working", "blocked"].includes(x.state));
}

test("a restart behind a dispatch pass that took the last slot is refused (at capacity)", async () => {
  const { r, failed } = await failedWithAWaitingTicket();
  // The pass is under way before the restart asks: it takes the slot first.
  await release(r);
  const response = await api(r, "POST", `/v1/runs/${failed.id}/restart`);
  expect(response.status).toBe(409);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("at_capacity");
  await r.engine.dispatcher.pass();
  expect(unfinished(r).map((x) => x.ticket)).toEqual(["DASH-2"]);
  // Nothing of the failed run changed.
  expect(r.engine.store.run(failed.id)?.state).toBe("failed");
});

test("a dispatch pass behind a restart finds the slot taken", async () => {
  const { r, failed } = await failedWithAWaitingTicket();
  // The restart is under way before the pass: it takes the slot first.
  const restarted = r.engine.dispatcher.restart(failed);
  await release(r);
  expect((await restarted).started).toBe(true);
  await r.engine.dispatcher.pass();
  expect(unfinished(r).map((x) => x.ticket)).toEqual(["DASH-1"]);
  expect(r.engine.store.ticket("dash", "DASH-2")?.status).toBe("refined");
});

/** A TCP port that is free now. */
function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port as number;
  server.stop(true);
  return port;
}
