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
