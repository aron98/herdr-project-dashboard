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
  tracker = new RunTracker({ store, runtime, now, reconnectMs: 5, onError: () => {} });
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

test("a run on a node that can't be listed is left until it can", async () => {
  const runtime = new FakeRuntime({ topology });
  await store.writeRun(run("r_3", { terminal: "gpu-box/t9", state: "working" }));
  runtime.machine("gpu-box", "unreachable");
  await startTracker(runtime);
  expect(store.run("r_3")?.state).toBe("working");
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
});
