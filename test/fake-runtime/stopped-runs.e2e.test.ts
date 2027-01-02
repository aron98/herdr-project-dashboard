/**
 * End to end (M6.20): what becomes of a run that ended without submitting
 * (§7.8), with the engine as `board-engine` starts it and the fake runtime.
 * A review run or a planning run is restarted from the CLI and the API; an
 * agent that works again after the stop grace goes on with its run and its
 * token, unless the run was restarted, cancelled, taken over or left behind
 * by its ticket.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main as board } from "../../packages/cli/main.ts";
import type { InboxItem, Run } from "../../packages/core/index.ts";
import { defaultConfigDir, type Engine, startEngine } from "../../packages/engine/main.ts";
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
## Acceptance criteria

- [ ] \`GET /health\` answers 200
`;
const REVIEW = {
  verdict: "pass",
  risk: "high",
  criteria: [{ text: "`GET /health` answers 200", met: true }],
  findings: [],
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface World {
  engine: Engine;
  runtime: FakeRuntime;
  home: string;
  token: string;
  /** Stops the engine; the fake runtime's terminals stay, as herdr-core's do. */
  stop(): Promise<void>;
  /** Starts it again. */
  start(graceMs?: number): Promise<void>;
}

/**
 * An engine with one project, whose stop grace is `graceMs`. The implementer
 * submits by itself unless `implementer` is `"waits"`; reviewers and planners
 * report `working` and leave the rest to the test.
 */
async function world(
  options: { graceMs?: number; implementer?: "submits" | "waits"; project?: string } = {},
): Promise<World> {
  const home = await tempDir();
  cleanups.push(() => removeDir(home));
  const configDir = defaultConfigDir(home);
  await mkdir(configDir, { recursive: true });
  const port = freePort();
  const profile = (name: string) => [`[agents.${name}]`, `argv = ["fake-${name}"]`];
  await writeFile(
    join(configDir, "config.toml"),
    [
      'data_dir = "~/data"',
      ...["implementer", "reviewer", "planner"].flatMap(profile),
      "[nodes.self]",
      'roles = ["control", "worker"]',
      "",
    ].join("\n"),
  );
  const project = join(home, "data/projects/dash");
  await mkdir(join(project, "tickets"), { recursive: true });
  await writeFile(
    join(project, "project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n${options.project ?? ""}`,
  );
  await writeFile(join(project, "tickets/DASH-1.md"), TICKET);

  let runtime: FakeRuntime | undefined;
  const works = {
    start(agent: FakeTerminal) {
      agent.status("working");
    },
  };
  const w = {} as World;
  let running: Engine | undefined;
  w.start = async (graceMs = options.graceMs ?? 20) => {
    running = await startEngine({
      update: false,
      home,
      configDir,
      bind: `127.0.0.1:${port}`,
      runtime: (topology) => {
        runtime ??= new FakeRuntime({ topology })
          .onExec((_node, argv) => {
            const line = argv.join(" ");
            if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
            if (argv[0] === "test") return { code: 0 };
            const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
            if (commit !== undefined) {
              return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
            }
            if (line.includes("rev-list --count")) return { stdout: "1\n" };
            if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
            if (line.includes("rev-parse --verify")) return { code: 1 };
            return {};
          })
          .program("fake-reviewer", works)
          .program("fake-planner", works)
          .program("fake-implementer", {
            async start(agent) {
              agent.status("working");
              if (options.implementer === "waits") return;
              await boardAs(agent, "submit", "DASH-1", "--summary", "Added it");
              agent.status("idle");
            },
          });
        return runtime;
      },
      tracker: { stopGraceMs: () => graceMs, reconnectMs: 10 },
    });
    w.engine = running;
    w.runtime = runtime as FakeRuntime;
    w.token = (await readFile(join(configDir, "token"), "utf8")).trim();
  };
  w.stop = async () => {
    const engine = running;
    running = undefined;
    await engine?.stop();
  };
  w.home = home;
  cleanups.push(w.stop);
  await w.start();
  return w;
}

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port as number;
  server.stop(true);
  return port;
}

/** Runs the real `board` in an agent's terminal, with its run's environment. */
function boardAs(agent: FakeTerminal, ...argv: string[]): Promise<number> {
  return board(argv, {
    env: agent.env,
    home: "/nonexistent",
    configDir: "/nonexistent/.config/herdr-board",
    cwd: "/",
    out: () => {},
    err: () => {},
  });
}

/** Runs the real `board` as the person. */
async function boardOf(w: World, ...argv: string[]): Promise<{ code: number; said: string }> {
  const said: string[] = [];
  const code = await board(argv, {
    env: { BOARD_URL: w.engine.server.url.toString(), BOARD_TOKEN: w.token },
    home: "/nonexistent",
    configDir: "/nonexistent/.config/herdr-board",
    out: (text) => said.push(text),
    err: (text) => said.push(text),
  });
  return { code, said: said.join("\n") };
}

async function waitFor<T>(check: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

const api = (w: World, method: string, path: string, token = w.token) =>
  fetch(new URL(path, w.engine.server.url), {
    method,
    headers: { authorization: `Bearer ${token}` },
  });

/** What the run's token gets: 200 while it is valid, 401 once it isn't. */
async function tokenStatus(w: World, agent: FakeTerminal): Promise<number> {
  const response = await api(w, "GET", "/v1/projects/dash", agent.env.BOARD_TOKEN as string);
  return response.status;
}

type Item = InboxItem & { restartable?: true; paused?: true };

async function stoppedItem(w: World): Promise<Item | undefined> {
  const { items } = (await (await api(w, "GET", "/v1/inbox")).json()) as { items: Item[] };
  return items.find((i) => i.kind === "agent_stopped");
}

const latest = (w: World, kind: Run["kind"]) =>
  w.engine.store
    .runs()
    .filter((r) => r.kind === kind)
    .at(-1);

/** Waits for the latest run of `kind` (other than `not`) to have its agent at work. */
async function working(w: World, kind: Run["kind"], not?: string) {
  const run = await waitFor(() => {
    const r = latest(w, kind);
    return r?.state === "working" && r.terminal !== null && r.id !== not ? r : undefined;
  }, `a working ${kind} run`);
  await w.runtime.settle();
  return { run, agent: w.runtime.terminal(run.terminal as string) };
}

const stateOf = (w: World, run: Run) => w.engine.store.run(run.id)?.state;

/** Lets the agent rest until the stop grace ended its run. */
async function rests(w: World, run: Run, agent: FakeTerminal): Promise<void> {
  agent.status("idle");
  await waitFor(() => stateOf(w, run) === "stopped", "the run to stop");
}

/** Lets every event so far, and what the tracker does about it, take effect. */
async function settled(w: World): Promise<void> {
  await w.runtime.settle();
  await w.engine.tracker.idle();
}

async function submitReview(w: World, agent: FakeTerminal): Promise<number> {
  const file = join(w.home, "review.json");
  await writeFile(file, JSON.stringify(REVIEW));
  return boardAs(agent, "review", "submit", "DASH-1", "--file", file);
}

const status = (w: World) => w.engine.store.ticket("dash", "DASH-1")?.status;

test("an answer after the stop grace: the review run goes on, and its review moves the ticket on", async () => {
  const w = await world();
  const { run, agent } = await working(w, "review");
  await rests(w, run, agent);
  expect(await stoppedItem(w)).toMatchObject({
    run: run.id,
    rested: true,
    restartable: true,
    reason: "the agent stopped without submitting; it may have asked something",
  });
  expect(await tokenStatus(w, agent)).toBe(401);

  // The person answers in its terminal.
  agent.status("working");
  await waitFor(() => stateOf(w, run) === "working", "the run to go on");
  expect(w.engine.store.run(run.id)?.ended_at).toBeNull();
  expect(w.engine.store.run(run.id)?.rested).toBeUndefined();
  expect(await stoppedItem(w)).toBeUndefined();
  expect(await tokenStatus(w, agent)).toBe(200);
  expect(await submitReview(w, agent)).toBe(0);
  expect(status(w)).toBe("human_review");
  agent.status("idle");
  await waitFor(() => stateOf(w, run) === "submitted", "submitted");
  expect(w.engine.store.runs().filter((r) => r.kind === "review")).toHaveLength(1);
});

test("a run that went on and rests again stops again", async () => {
  const w = await world({ implementer: "waits" });
  const { run, agent } = await working(w, "implement");
  await rests(w, run, agent);
  agent.status("working");
  // The turn is over before the engine has looked at the run.
  agent.status("idle");
  await settled(w);
  await waitFor(() => stateOf(w, run) === "stopped", "stopped again");
  agent.status("working");
  await waitFor(() => stateOf(w, run) === "working", "working again");
  expect(await boardAs(agent, "submit", "DASH-1", "--summary", "Added it")).toBe(0);
  expect(status(w)).toBe("agent_review");
});

test("an agent that went on while the engine was stopped has its run back at start-up", async () => {
  const w = await world();
  const { run, agent } = await working(w, "review");
  await rests(w, run, agent);
  await w.stop();
  agent.status("working");
  await w.start(60_000);
  await waitFor(() => stateOf(w, run) === "working", "the run to go on");
  expect(await submitReview(w, agent)).toBe(0);
  expect(status(w)).toBe("human_review");
});

test("a stopped review run is restarted by its ticket's key; the new review moves the ticket on", async () => {
  const w = await world();
  const first = await working(w, "review");
  await rests(w, first.run, first.agent);

  const restarted = await boardOf(w, "run", "restart", "DASH-1");
  expect(restarted).toMatchObject({ code: 0 });
  const second = await working(w, "review", first.run.id);
  expect(restarted.said).toBe(`Restarted DASH-1: a new run ${second.run.id} started on self.`);
  // The same submission, in the same folder, where no other agent is left.
  expect(second.run).toMatchObject({
    head: first.run.head as string,
    worktree: first.run.worktree as string,
    profile: "reviewer",
  });
  expect(first.agent.live).toBe(false);
  expect(await stoppedItem(w)).toBeUndefined();
  expect(await tokenStatus(w, first.agent)).toBe(401);
  expect(await submitReview(w, first.agent)).not.toBe(0);

  expect(await submitReview(w, second.agent)).toBe(0);
  expect(status(w)).toBe("human_review");
  expect(w.engine.store.reviews("dash").map((r) => [r.round, r.run])).toEqual([[1, second.run.id]]);
  // Its review is in: nothing is left to restart.
  const again = await api(w, "POST", `/v1/runs/${second.run.id}/restart`);
  expect(again.status).toBe(409);
});

test("a failed and a cancelled review run are restarted; one under way isn't", async () => {
  const w = await world({ graceMs: 60_000 });
  const first = await working(w, "review");
  const restart = (run: Run) => api(w, "POST", `/v1/runs/${run.id}/restart`);
  const refused = await restart(first.run);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: "not_restartable" } });

  first.agent.exit(1);
  await waitFor(() => stateOf(w, first.run) === "failed", "failed");
  const item = await stoppedItem(w);
  expect(item).toMatchObject({ run: first.run.id, restartable: true });
  expect(item?.rested).toBeUndefined();
  expect((await restart(first.run)).status).toBe(200);
  const second = await working(w, "review", first.run.id);

  // Cancelled, it has no inbox item: the Runs tab offers the restart.
  expect((await boardOf(w, "run", "cancel", second.run.id)).code).toBe(0);
  const listed = async () =>
    (
      (await (await api(w, "GET", "/v1/tickets/DASH-1/runs")).json()) as {
        runs: { id: string; restartable?: true }[];
      }
    ).runs
      .filter((r) => r.restartable)
      .map((r) => r.id);
  expect(await listed()).toEqual([second.run.id]);
  // The first is no longer the latest.
  expect(await (await restart(first.run)).json()).toMatchObject({ error: { code: "not_latest" } });
  expect((await restart(second.run)).status).toBe(200);
  const third = await working(w, "review", second.run.id);
  expect(await listed()).toEqual([]);
  expect(await submitReview(w, third.agent)).toBe(0);
  expect(status(w)).toBe("human_review");
});

test("a review run is restarted only within max_reviewers and while its ticket is in that review", async () => {
  const w = await world({ project: "max_reviewers = 1\n" });
  const { run, agent } = await working(w, "review");
  await rests(w, run, agent);
  const code = async () =>
    (
      (await (await api(w, "POST", `/v1/runs/${run.id}/restart`)).json()) as {
        error?: { code: string };
      }
    ).error?.code;
  // Another ticket's reviewer has the one place.
  await w.engine.store.createTicket(
    "dash",
    (key) => ({
      key,
      type: "task",
      title: "Another",
      status: "agent_review",
      agent: "never",
      created: run.started_at,
      updated: run.started_at,
      body: "",
    }),
    "human",
  );
  const other: Run = {
    ...run,
    id: "r_other",
    ticket: "DASH-2",
    terminal: "t99",
    state: "working",
    ended_at: null,
  };
  await w.engine.store.writeRun(other);
  expect(await code()).toBe("at_capacity");
  expect(agent.live).toBe(true);
  // Going on counts against the limit again, also beyond it.
  agent.status("working");
  await waitFor(() => stateOf(w, run) === "working", "the run to go on");
  await rests(w, run, agent);

  await w.engine.store.updateTicket(
    "dash",
    "DASH-1",
    (t) => ({ ...t, status: "human_review" }),
    "human",
  );
  expect(await code()).toBe("not_restartable");
  // Still in a review state, but not in the one the run was for.
  expect((await stoppedItem(w))?.restartable).toBeUndefined();
});

test("a cancelled run, and one whose ticket moved on and came back, stay ended", async () => {
  const w = await world({ implementer: "waits" });
  const { run, agent } = await working(w, "implement");
  await rests(w, run, agent);
  const move = (to: string) =>
    w.engine.store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({ ...t, status: to, agent: "never", updated: new Date().toISOString() }),
      "human",
    );
  await move("refined");
  await move("in_progress");
  agent.status("working");
  await settled(w);
  expect(stateOf(w, run)).toBe("stopped");
  expect(await tokenStatus(w, agent)).toBe(401);

  const c = await world({ implementer: "waits" });
  const second = await working(c, "implement");
  await rests(c, second.run, second.agent);
  expect((await boardOf(c, "run", "cancel", "DASH-1")).code).toBe(0);
  second.agent.status("working");
  await settled(c);
  expect(stateOf(c, second.run)).toBe("cancelled");
  expect(await tokenStatus(c, second.agent)).toBe(401);
});

test("a run taken over stays ended, also once its ticket is in progress again", async () => {
  const w = await world({ implementer: "waits" });
  const { run, agent } = await working(w, "implement");
  await rests(w, run, agent);
  expect((await boardOf(w, "run", "take-over", "DASH-1")).code).toBe(0);
  agent.status("working");
  await settled(w);
  expect(stateOf(w, run)).toBe("stopped");
  await w.engine.store.updateTicket(
    "dash",
    "DASH-1",
    (t) => ({ ...t, status: "in_progress" }),
    "human",
  );
  agent.status("idle");
  agent.status("working");
  await settled(w);
  expect(stateOf(w, run)).toBe("stopped");
  expect(await tokenStatus(w, agent)).toBe(401);
});

test("an answer during a restart doesn't bring the old run back beside the new one", async () => {
  const w = await world({ implementer: "waits" });
  const { run, agent } = await working(w, "implement");
  await rests(w, run, agent);
  const restarted = api(w, "POST", `/v1/runs/${run.id}/restart`);
  agent.status("working");
  const response = await restarted;
  await settled(w);
  const unfinished = w.engine.store.runs().filter((r) => r.ended_at === null);
  // Whichever came first, one agent works there, with the restart's token.
  expect(response.status).toBe(200);
  expect(unfinished.map((r) => r.id)).toEqual([((await response.json()) as { run: Run }).run.id]);
  expect(agent.live).toBe(false);
  expect(await tokenStatus(w, agent)).toBe(401);
});

test("in a paused project a stopped run isn't restarted, and goes on only while its agent may finish", async () => {
  const w = await world();
  const { run, agent } = await working(w, "review");
  await rests(w, run, agent);
  const post = (path: string, body: object) =>
    fetch(new URL(path, w.engine.server.url), {
      method: "POST",
      headers: { authorization: `Bearer ${w.token}` },
      body: JSON.stringify(body),
    });
  expect((await post("/v1/projects/dash/pause", { agents: "finish" })).status).toBe(200);
  const item = await stoppedItem(w);
  expect(item).toMatchObject({ run: run.id, rested: true, paused: true });
  expect(item?.restartable).toBeUndefined();
  const refused = await api(w, "POST", `/v1/runs/${run.id}/restart`);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: "project_paused" } });

  // Its agent was there before the pause: an answer still reaches it.
  agent.status("working");
  await waitFor(() => stateOf(w, run) === "working", "the run to go on");
  await rests(w, run, agent);

  // "End them now" means the one that rests, too.
  expect((await post("/v1/projects/dash/pause", { agents: "end" })).status).toBe(200);
  expect(agent.live).toBe(false);
  await settled(w);
  expect(w.engine.store.run(run.id)).toMatchObject({ state: "stopped" });
  expect(w.engine.store.run(run.id)?.rested).toBeUndefined();
  expect(await tokenStatus(w, agent)).toBe(401);

  expect((await post("/v1/projects/dash/resume", {})).status).toBe(200);
  expect(await stoppedItem(w)).toMatchObject({ run: run.id, restartable: true });
  expect((await api(w, "POST", `/v1/runs/${run.id}/restart`)).status).toBeLessThan(300);
  await working(w, "review", run.id);
});

test("a planning run goes on after an answer, and is restarted with its request", async () => {
  const w = await world({ implementer: "waits" });
  expect((await boardOf(w, "plan", "dash", "Build the pulse drawer")).code).toBe(0);
  const first = await working(w, "plan");
  await rests(w, first.run, first.agent);
  expect(await stoppedItem(w)).toMatchObject({ run: first.run.id, run_kind: "plan" });
  first.agent.status("working");
  await waitFor(() => stateOf(w, first.run) === "working", "the run to go on");
  expect(await stoppedItem(w)).toBeUndefined();

  await rests(w, first.run, first.agent);
  expect(await stoppedItem(w)).toMatchObject({ restartable: true, rested: true });
  expect((await boardOf(w, "run", "restart", first.run.id)).code).toBe(0);
  const second = await working(w, "plan", first.run.id);
  expect(second.run.prompt).toBe("Build the pulse drawer");
  expect(first.agent.live).toBe(false);
  expect(await stoppedItem(w)).toBeUndefined();
  expect(await tokenStatus(w, first.agent)).toBe(401);
  const stale = await api(w, "POST", `/v1/runs/${first.run.id}/restart`);
  expect(await stale.json()).toMatchObject({ error: { code: "not_latest" } });
  // The planner's draft is accepted.
  const file = join(w.home, "draft.json");
  await writeFile(
    file,
    JSON.stringify({ tickets: [{ ref: "a", type: "task", title: "A", body: "" }] }),
  );
  expect(await boardAs(second.agent, "draft", "submit", "--file", file)).toBe(0);
});

test("a planning run cancelled after it submitted its draft isn't restarted", async () => {
  const w = await world();
  expect((await boardOf(w, "plan", "dash", "Build the pulse drawer")).code).toBe(0);
  const { run, agent } = await working(w, "plan");
  const file = join(w.home, "draft.json");
  const tickets = [{ ref: "a", type: "task", title: "A", body: "" }];
  await writeFile(file, JSON.stringify({ tickets }));
  expect(await boardAs(agent, "draft", "submit", "--file", file)).toBe(0);
  agent.status("blocked");
  await waitFor(() => stateOf(w, run) === "blocked", "blocked");
  expect((await boardOf(w, "run", "cancel", run.id)).code).toBe(0);
  expect(w.engine.store.run(run.id)).toMatchObject({
    state: "cancelled",
    submitted_at: expect.any(String),
  });

  const refused = await api(w, "POST", `/v1/runs/${run.id}/restart`);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    error: { code: "not_restartable", message: expect.stringContaining("has submitted") },
  });
  expect(w.engine.store.runs().filter((r) => r.kind === "plan")).toHaveLength(1);
});

test("a run whose terminal ended after the stop grace no longer offers its agent", async () => {
  const restedOf = (w: World, run: Run) => w.engine.store.run(run.id)?.rested;
  // The person closes the terminal.
  const w = await world({ implementer: "waits" });
  const { run, agent } = await working(w, "implement");
  await rests(w, run, agent);
  expect(restedOf(w, run)).toBe(true);
  agent.exit(0);
  await waitFor(() => restedOf(w, run) === undefined, "the run not to rest any more");
  expect(stateOf(w, run)).toBe("stopped");
  expect((await stoppedItem(w))?.rested).toBeUndefined();

  // A restart ends it, when a later run has started.
  const r = await world({ implementer: "waits" });
  const first = await working(r, "implement");
  await rests(r, first.run, first.agent);
  expect((await boardOf(r, "run", "restart", "DASH-1")).code).toBe(0);
  await working(r, "implement", first.run.id);
  await settled(r);
  expect(first.agent.live).toBe(false);
  expect(restedOf(r, first.run)).toBeUndefined();

  // It ends while the engine is stopped.
  const s = await world({ implementer: "waits" });
  const unseen = await working(s, "implement");
  await rests(s, unseen.run, unseen.agent);
  await s.stop();
  unseen.agent.exit(0);
  await s.start();
  await waitFor(() => restedOf(s, unseen.run) === undefined, "reconciliation to see it");
});
