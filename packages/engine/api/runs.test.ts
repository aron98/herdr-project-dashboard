/**
 * The person's actions on runs (§7.8, §13.3) during start-up: they wait
 * until the tracker has reconciled the runs left from before, and then act
 * on the reconciled states.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { Router } from "./router.ts";
import { runRoutes } from "./runs.ts";
import { type ApiContext, createHandler } from "./server.ts";

const TOKEN = "human-token-0123456789";
const NOW = new Date("2026-12-01T12:00:00Z");
const topology = Topology.fromConfig({
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
});

let dir: string;
let store: Store;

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
  await store.writeRun({
    id: "r_1",
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t1",
    worktree: "/home/dev/wt/DASH-1",
    branch: "board/DASH-1",
    state: "working",
    started_at: "2026-12-01T11:00:00Z",
    ended_at: null,
  });
});
afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

/**
 * The run routes with a tracker still reconciling: `reconcile()` finishes
 * it, finding r_1's terminal gone (the run fails, as reconciliation does).
 */
function startingUp() {
  const runtime = new FakeRuntime({ topology });
  let finish = () => {};
  const reconciled = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const restarts: string[] = [];
  const context = {
    store,
    runtime,
    now: () => NOW,
    tracker: { submitted: () => {}, reconciled: () => reconciled },
    dispatcher: {
      restart: async (run: Run) => {
        restarts.push(store.run(run.id)?.state ?? "");
        return { started: false as const, run, reason: "stub" };
      },
    },
  } as unknown as ApiContext;
  const router = new Router();
  runRoutes(router, context);
  const handle = createHandler(router, TOKEN, () => {});
  const post = (path: string) =>
    handle(
      new Request(`http://127.0.0.1${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    );
  const reconcile = async () => {
    await store.updateRun("r_1", (r) => ({
      ...r,
      state: "failed",
      error: "its terminal is gone (reconciliation)",
      ended_at: NOW.toISOString(),
    }));
    finish();
  };
  return { runtime, post, reconcile, restarts };
}

/** Whether `promise` has settled, after letting everything ready run. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  return done;
}

test("a cancel during start-up waits for reconciliation and acts on the reconciled run", async () => {
  const { runtime, post, reconcile } = startingUp();
  const cancel = post("/v1/runs/r_1/cancel");
  expect(await settled(cancel)).toBe(false);
  expect(runtime.callsOf("kill")).toEqual([]);
  expect(store.run("r_1")?.state).toBe("working");

  await reconcile();
  const response = await cancel;
  expect(response.status).toBe(200);
  // The run had failed: it is cancelled without killing anything, and
  // without the failure's error.
  expect(((await response.json()) as { run: Run }).run).toMatchObject({ state: "cancelled" });
  expect(store.run("r_1")?.error).toBeUndefined();
  expect(runtime.callsOf("kill")).toEqual([]);
});

test("a restart and a take-over during start-up wait for reconciliation too", async () => {
  const { post, reconcile, restarts } = startingUp();
  const restart = post("/v1/runs/r_1/restart");
  const takeOver = post("/v1/runs/r_1/take-over");
  expect(await settled(restart)).toBe(false);
  expect(await settled(takeOver)).toBe(false);
  expect(restarts).toEqual([]);
  expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");

  await reconcile();
  expect((await restart).status).toBe(200);
  expect(restarts).toEqual(["failed"]);
  expect((await takeOver).status).toBe(200);
  expect(store.ticket("dash", "DASH-1")).toMatchObject({ status: "refined", agent: "never" });
});
