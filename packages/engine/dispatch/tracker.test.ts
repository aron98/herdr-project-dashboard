/**
 * The run tracker (§7.8) and the person's actions on runs, with a temporary
 * data folder and the fake runtime. The engine as a whole is in
 * `test/fake-runtime/track.e2e.test.ts`.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { cancelRun, RunActionError, restartRun, takeOver } from "./actions.ts";
import { runLabels } from "./start.ts";
import { RunTracker } from "./tracker.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const now = () => NOW;

let dir: string;
let store: Store;
let tracker: RunTracker | undefined;
const topology = Topology.fromConfig({
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
});

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n',
  );
  // Another project, whose runs share the nodes.
  await mkdir(join(dir, "projects/web/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/web/project.toml"),
    'name = "Web"\nkey_prefix = "WEB"\nrepo = "git@example.com:example/web.git"\n',
  );
  await writeFile(
    join(dir, "projects/dash/tickets/DASH-1.md"),
    [
      "---",
      "key: DASH-1",
      "type: task",
      "title: One",
      "status: in_progress",
      "created: 2026-11-30T10:00:00Z",
      "updated: 2026-11-30T10:00:00Z",
      "---",
      "",
    ].join("\n"),
  );
  store = await Store.open({ dataDir: dir, watch: false });
});
afterEach(async () => {
  await tracker?.stop();
  tracker = undefined;
  await store.close();
  await removeDir(dir);
});

function run(id: string, fields: Partial<Run> = {}): Run {
  return {
    id,
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "gpu-box",
    terminal: null,
    worktree: "/home/dev/wt/DASH-1",
    branch: "board/DASH-1",
    state: "starting",
    started_at: "2026-12-01T11:00:00Z",
    ended_at: null,
    ...fields,
  };
}

async function startTracker(runtime: FakeRuntime): Promise<RunTracker> {
  tracker = new RunTracker({ store, runtime, topology, now, reconnectMs: 5, onError: () => {} });
  await tracker.start();
  return tracker;
}

test("a run whose start was cut short after `hc run` is adopted by its label", async () => {
  const runtime = new FakeRuntime({ topology });
  const orphan = await store.writeRun(run("r_1"));
  const terminal = await runtime.start("gpu-box", ["agent"], { labels: runLabels(orphan) });
  runtime.terminal(terminal.address).status("blocked");
  await runtime.settle();
  await startTracker(runtime);
  expect(store.run("r_1")).toMatchObject({ terminal: terminal.address, state: "blocked" });
});

test("a run this engine is starting is left to its start", async () => {
  const runtime = new FakeRuntime({ topology });
  const t = await startTracker(runtime);
  await store.writeRun(run("r_2"));
  await t.reconcile("dash");
  expect(store.run("r_2")?.state).toBe("starting");
  // Its terminal's first status records it.
  const terminal = await runtime.start("gpu-box", ["agent"], { labels: runLabels(run("r_2")) });
  runtime.terminal(terminal.address).status("working");
  await runtime.settle();
  await t.idle();
  expect(store.run("r_2")).toMatchObject({ terminal: terminal.address, state: "working" });
});

test("runs on an unreachable worker are left alone, though its listing answers (stale)", async () => {
  const runtime = new FakeRuntime({ topology });
  const live = await store.writeRun(run("r_3"));
  const terminal = await runtime.start("gpu-box", ["agent"], { labels: runLabels(live) });
  runtime.terminal(terminal.address).status("working");
  await store.updateRun("r_3", (r) => ({ ...r, terminal: terminal.address, state: "working" }));
  // A run whose terminal herdr-core never heard of on that worker.
  await store.writeRun(run("r_4", { terminal: "gpu-box/t9", state: "working" }));
  await runtime.settle();
  runtime.machine("gpu-box", "unreachable", "no route to host");
  // While it is away the agent ends; herdr-core still lists it as it was.
  runtime.terminal(terminal.address).exit(1);
  expect((await runtime.list("gpu-box")).map((t) => [t.address, t.state])).toEqual([
    [terminal.address, "live"],
  ]);

  const t = await startTracker(runtime);
  expect(store.run("r_3")?.state).toBe("working");
  expect(store.run("r_4")?.state).toBe("working");
  expect(runtime.callsOf("machines").length).toBeGreaterThan(0);

  // Once it is back, its snapshot reconciles both runs.
  runtime.machine("gpu-box", "connected");
  await runtime.settle();
  await t.idle();
  expect(store.run("r_3")).toMatchObject({
    state: "failed",
    error: "the agent's terminal ended without a submission (exit code 1)",
  });
  expect(store.run("r_4")?.state).toBe("failed");
});

test("actions refuse what they can't do", async () => {
  const runtime = new FakeRuntime({ topology });
  const options = { store, runtime, now };
  await store.writeRun(run("r_old", { state: "cancelled", ended_at: "2026-12-01T11:00:00Z" }));
  const starting = await store.writeRun(run("r_new", { started_at: "2026-12-01T11:30:00Z" }));
  const refused = async (action: Promise<unknown>) => {
    try {
      await action;
    } catch (error) {
      if (error instanceof RunActionError) return error.code;
      throw error;
    }
    return "allowed";
  };
  expect(await refused(cancelRun(options, starting))).toBe("run_starting");
  // A later run of another kind doesn't make the implementation run older.
  await store.writeRun(run("r_review", { kind: "review", started_at: "2026-12-01T11:45:00Z" }));
  expect(await refused(takeOver(options, store.run("r_review") as Run))).toBe("cannot_take_over");
  expect(await refused(cancelRun(options, store.run("r_old") as Run))).toBe("not_cancellable");
  expect(await refused(takeOver(options, store.run("r_old") as Run))).toBe("not_latest");
  const startOptions = { ...options, topology, configDir: dir, engineUrl: "http://x" };
  expect(await refused(restartRun(startOptions, store.run("r_old") as Run))).toBe("not_latest");
  // A ticket that left its active state can't be restarted.
  await store.updateRun("r_new", (r) => ({
    ...r,
    terminal: "gpu-box/t1",
    state: "failed",
    ended_at: NOW.toISOString(),
  }));
  await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "agent_review" }), "human");
  expect(await refused(restartRun(startOptions, store.run("r_new") as Run))).toBe(
    "not_restartable",
  );
  expect(await refused(takeOver(options, store.run("r_new") as Run))).toBe("cannot_take_over");
  expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");
});

test("the latest implementation run can be acted on despite a later run of another kind", async () => {
  const runtime = new FakeRuntime({ topology });
  const options = { store, runtime, now };
  await store.writeRun(
    run("r_impl", { terminal: "gpu-box/t1", state: "failed", ended_at: NOW.toISOString() }),
  );
  await store.writeRun(run("r_review", { kind: "review", started_at: "2026-12-01T11:30:00Z" }));
  const { ticket } = await takeOver(options, store.run("r_impl") as Run);
  expect(ticket).toMatchObject({ status: "refined", agent: "never" });
});

test("a run the person cancels keeps no failure the tracker recorded", async () => {
  const runtime = new FakeRuntime({ topology });
  const options = { store, runtime, now };
  const live = await store.writeRun(run("r_5"));
  const terminal = await runtime.start("gpu-box", ["agent"], { labels: runLabels(live) });
  await store.updateRun("r_5", (r) => ({ ...r, terminal: terminal.address, state: "working" }));
  // The tracker saw the kill first and failed the run.
  const failing = runtime.kill.bind(runtime);
  runtime.kill = async (address) => {
    const info = await failing(address);
    await store.updateRun("r_5", (r) => ({
      ...r,
      state: "failed",
      error: "the agent's terminal ended without a submission (signal 1, killed)",
      ended_at: NOW.toISOString(),
    }));
    return info;
  };
  const cancelledRun = await cancelRun(options, store.run("r_5") as Run);
  expect(cancelledRun.state).toBe("cancelled");
  expect(cancelledRun.error).toBeUndefined();
  // A failed run the person cancels afterwards drops its error too.
  await store.writeRun(
    run("r_6", {
      terminal: "gpu-box/t8",
      state: "failed",
      error: "boom",
      ended_at: NOW.toISOString(),
      started_at: "2026-12-01T11:50:00Z",
    }),
  );
  expect((await cancelRun(options, store.run("r_6") as Run)).error).toBeUndefined();
});

/** The code of the `RunActionError` an action was refused with, or `allowed`. */
async function refusal(action: Promise<unknown>): Promise<string> {
  try {
    await action;
  } catch (error) {
    if (error instanceof RunActionError) return error.code;
    throw error;
  }
  return "allowed";
}

test("a restart is refused when the project's limit is reached; the run it replaces doesn't count", async () => {
  const runtime = new FakeRuntime({ topology });
  const options = { store, runtime, now, topology, configDir: dir, engineUrl: "http://x" };
  await store.writeRun(
    run("r_1", { terminal: "gpu-box/t1", state: "failed", ended_at: NOW.toISOString() }),
  );
  // Three runs of other tickets: the default `max_agents` (3) is reached.
  for (const key of ["DASH-2", "DASH-3", "DASH-4"]) {
    await store.writeRun(
      run(`r_${key}`, { ticket: key, node: "self", terminal: `t_${key}`, state: "working" }),
    );
  }
  expect(await refusal(restartRun(options, store.run("r_1") as Run))).toBe("at_capacity");
  // Nothing was ended or started.
  expect(runtime.callsOf("kill")).toEqual([]);
  expect(store.run("r_1")?.state).toBe("failed");
  expect(store.runs().length).toBe(4);

  // A run under way is among the three: restarting it replaces it, so there is room.
  await store.updateRun("r_DASH-4", (r) => ({
    ...r,
    state: "cancelled",
    ended_at: NOW.toISOString(),
  }));
  await store.updateRun("r_1", (r) => ({ ...r, state: "working", ended_at: null }));
  const result = await restartRun(options, store.run("r_1") as Run);
  expect(result.run.id).not.toBe("r_1");
  expect(store.run("r_1")?.state).toBe("cancelled");
});

test("a restart is refused when its node's limit is reached", async () => {
  const limited = Topology.fromConfig({
    nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"], max_agents: 1 } },
  });
  const runtime = new FakeRuntime({ topology: limited });
  const options = { store, runtime, now, topology: limited, configDir: dir, engineUrl: "x" };
  await store.writeRun(
    run("r_1", { terminal: "gpu-box/t1", state: "stopped", ended_at: NOW.toISOString() }),
  );
  // Another project's run takes the worker's one slot.
  await store.writeRun(
    run("r_other", { project: "web", ticket: "WEB-1", terminal: "gpu-box/t5", state: "working" }),
  );
  expect(await refusal(restartRun(options, store.run("r_1") as Run))).toBe("at_capacity");
  expect(runtime.callsOf("kill")).toEqual([]);
});

test("on a tie in started_at, the latest run is the one with the greater id, as in the views", async () => {
  const runtime = new FakeRuntime({ topology });
  const options = { store, runtime, now, topology, configDir: dir, engineUrl: "http://x" };
  const ended = { state: "failed", ended_at: NOW.toISOString() } as const;
  // r_b is written first, so r_a comes last in the store's order.
  await store.writeRun(run("r_b", { ...ended, started_at: "2026-12-01T11:00:00Z" }));
  await store.writeRun(run("r_a", { ...ended, started_at: "2026-12-01T11:00:00Z" }));
  expect(await refusal(takeOver(options, store.run("r_a") as Run))).toBe("not_latest");
  expect(await refusal(restartRun(options, store.run("r_a") as Run))).toBe("not_latest");
  const { run: next } = await restartRun(options, store.run("r_b") as Run);
  expect(next.id).not.toBe("r_b");
});

test("a run that failed before it got a terminal can be restarted, taken over or cancelled", async () => {
  const runtime = new FakeRuntime({ topology });
  const options = { store, runtime, now, topology, configDir: dir, engineUrl: "http://x" };
  const failed = { state: "failed", terminal: null, ended_at: NOW.toISOString() } as const;
  await store.writeRun(run("r_1", { ...failed, error: "the checkout failed" }));
  const { run: next } = await restartRun(options, store.run("r_1") as Run);
  expect(next.id).not.toBe("r_1");
  // It was over already: it stays failed, and there was no agent to end.
  expect(store.run("r_1")?.state).toBe("failed");
  expect(runtime.callsOf("kill")).toEqual([]);

  // The new run fails before it gets a terminal too; then it is taken over.
  await store.updateRun(next.id, (r) => ({ ...r, ...failed }));
  const taken = await takeOver(options, store.run(next.id) as Run);
  expect(taken.ticket).toMatchObject({ agent: "never" });
  expect(taken.ticket.status).not.toBe("in_progress");
  expect(runtime.callsOf("kill")).toEqual([]);

  await store.writeRun(run("r_3", { ...failed, started_at: "2026-12-01T11:59:00Z" }));
  expect((await cancelRun(options, store.run("r_3") as Run)).state).toBe("cancelled");
});

test("two restarts of one run at once start one new run; the second is refused", async () => {
  const runtime = new FakeRuntime({ topology });
  const options = { store, runtime, now, topology, configDir: dir, engineUrl: "http://x" };
  await store.writeRun(
    run("r_1", { terminal: "gpu-box/t1", state: "failed", ended_at: NOW.toISOString() }),
  );
  const stale = store.run("r_1") as Run;
  const [first, second] = await Promise.all([
    restartRun(options, stale).then(
      (r) => r.run.id,
      (e: RunActionError) => e.code,
    ),
    restartRun(options, stale).then(
      (r) => r.run.id,
      (e: RunActionError) => e.code,
    ),
  ]);
  expect(first).toMatch(/^r_[0-9a-f]{12}$/);
  expect(second).toBe("not_latest");
  expect(
    store
      .runs()
      .filter((r) => r.id !== "r_1")
      .map((r) => r.id),
  ).toEqual([first]);
});

test("a take-over and a cancel queued behind a restart see what it left", async () => {
  const runtime = new FakeRuntime({ topology });
  const options = { store, runtime, now, topology, configDir: dir, engineUrl: "http://x" };
  await store.writeRun(
    run("r_1", { terminal: "gpu-box/t1", state: "stopped", ended_at: NOW.toISOString() }),
  );
  const stale = store.run("r_1") as Run;
  const restarted = restartRun(options, stale);
  const takenOver = refusal(takeOver(options, stale));
  const cancelled = cancelRun(options, stale);
  const { run: next } = await restarted;
  // r_1 is no longer the ticket's latest run: the ticket isn't taken from the new one.
  expect(await takenOver).toBe("not_latest");
  expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
  // Cancelling the stopped r_1 leaves the new run alone.
  expect((await cancelled).state).toBe("cancelled");
  expect(store.run(next.id)?.state).toBe(next.state);
});

test("runs on a node the config no longer has end at reconciliation", async () => {
  const runtime = new FakeRuntime({ topology });
  await store.writeRun(
    run("r_gone", { node: "old-box", terminal: "old-box/t1", state: "working" }),
  );
  await store.writeRun(
    run("r_done", {
      node: "old-box",
      terminal: "old-box/t2",
      state: "working",
      submitted_at: "2026-12-01T11:40:00Z",
      started_at: "2026-12-01T11:10:00Z",
    }),
  );
  await startTracker(runtime);
  expect(store.run("r_gone")).toMatchObject({
    state: "failed",
    error:
      "its node old-box is no longer in the config, so the engine can't follow or end its agent",
  });
  expect(store.run("r_done")?.state).toBe("submitted");
  expect(store.run("r_done")?.error).toBeUndefined();
});

test("the tracker tells when the runs left from before are reconciled", async () => {
  const runtime = new FakeRuntime({ topology });
  await store.writeRun(run("r_left", { terminal: "gpu-box/t3", state: "working" }));
  tracker = new RunTracker({ store, runtime, topology, now, onError: () => {} });
  let reconciled = false;
  void tracker.reconciled().then(() => {
    reconciled = true;
  });
  await tracker.start();
  await tracker.reconciled();
  expect(reconciled).toBe(true);
  expect(store.run("r_left")?.state).toBe("failed");
  // A tracker stopped before it started doesn't keep actions waiting.
  const never = new RunTracker({ store, runtime, topology, now, onError: () => {} });
  await never.stop();
  await never.reconciled();
});

test("a stopped run goes on only in its own live terminal, and not one handed off at a usage limit", async () => {
  const runtime = new FakeRuntime({ topology });
  const t = await startTracker(runtime);
  /** A stopped run, its agent resting in a live terminal; the agent then works again. */
  const answered = async (id: string, fields: Partial<Run>, recorded?: string) => {
    const token = `token-${id}`;
    const fresh = await store.writeRun(run(id), { token });
    const { address } = await runtime.start("gpu-box", ["agent"], { labels: runLabels(fresh) });
    await store.updateRun(id, (r) => ({
      ...r,
      terminal: recorded ?? address,
      state: "stopped",
      ended_at: NOW.toISOString(),
      ...fields,
    }));
    runtime.terminal(address).status("working");
    await runtime.settle();
    await t.idle();
    const outcome = { state: store.run(id)?.state, token: store.runOfToken(token)?.id };
    await store.updateRun(id, ({ rested: _, ...r }) => ({
      ...r,
      state: "cancelled",
      ended_at: NOW.toISOString(),
      dropped: true,
    }));
    return outcome;
  };
  const ended = { state: "stopped", token: undefined } as const;
  const limit = { account: "company", reason: "session", until: "2026-12-01T15:00:00Z" } as const;
  expect(await answered("r_limit", { limit })).toEqual(ended);
  // Another terminal than the one the run recorded.
  expect(await answered("r_moved", { rested: true }, "gpu-box/t99")).toEqual(ended);
  expect(await answered("r_rested", { rested: true })).toEqual({
    state: "working",
    token: "r_rested",
  });
});
