/**
 * The `cleanup` effect (§6.3): after `keep_worktrees`, the worktrees and
 * finished terminals of a closed ticket's runs go, once, on reachable
 * nodes. The worktree removal runs on a temporary clone.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Project, Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import type { ExecResult } from "../runtime/types.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { prepareCheckout } from "./checkout.ts";
import { cleanupDue, cleanupWorktrees, keepWorktreesMs } from "./cleanup.ts";

const GLOBAL: GlobalConfig = {
  default_node: "gpu-box",
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
};
const topology = Topology.fromConfig(GLOBAL);
/** Tickets were last changed (and so entered their state) on 2026-11-30 at 10:00. */
const ENTERED = Date.parse("2026-11-30T10:00:00Z");
const DAY = 86_400_000;

let root: string;
let home: string;
let dataDir: string;
let store: Store;

async function sh(argv: string[], cwd?: string): Promise<Partial<ExecResult>> {
  const proc = Bun.spawn(argv, {
    cwd: cwd ?? root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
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

async function must(argv: string[], cwd?: string): Promise<string> {
  const result = await sh(argv, cwd);
  if (result.code !== 0) throw new Error(`${argv.join(" ")}: ${result.stderr}`);
  return result.stdout ?? "";
}

async function openStore(statuses: Record<string, string>, settings = ""): Promise<void> {
  await mkdir(join(dataDir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dataDir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "${join(root, "origin")}"\nbase_branch = "main"\n${settings}`,
  );
  for (const [key, status] of Object.entries(statuses)) {
    await writeFile(
      join(dataDir, `projects/dash/tickets/${key}.md`),
      [
        "---",
        `key: ${key}`,
        "type: task",
        `title: Ticket ${key}`,
        `status: ${status}`,
        "created: 2026-11-30T10:00:00Z",
        "updated: 2026-11-30T10:00:00Z",
        "---",
        "",
      ].join("\n"),
    );
  }
  store = await Store.open({ dataDir, global: GLOBAL, watch: false });
}

const project = () => store.project("dash") as Project;

function run(id: string, ticket: string, fields: Partial<Run> = {}): Run {
  return {
    id,
    kind: "implement",
    project: "dash",
    ticket,
    profile: "implementer",
    node: "gpu-box",
    terminal: `gpu-box/${id}`,
    worktree: `/home/dev/wt/${ticket}`,
    branch: `board/${ticket}`,
    state: "submitted",
    submitted_at: "2026-11-29T11:00:00Z",
    started_at: "2026-11-29T10:00:00Z",
    ended_at: "2026-11-29T11:01:00Z",
    ...fields,
  };
}

async function reachability(runtime: FakeRuntime) {
  return new NodesService(topology, runtime, { now: () => new Date(ENTERED) }).check();
}

beforeEach(async () => {
  root = await realpath(await tempDir());
  home = join(root, "home");
  dataDir = join(root, "data");
  await must(["mkdir", "-p", home, dataDir]);
});
afterEach(async () => {
  await store?.close();
  await removeDir(root);
});

describe("which runs cleanup cleans (§6.3)", () => {
  test("keep_worktrees is 7 days unless the project says", async () => {
    expect(keepWorktreesMs({})).toBe(7 * DAY);
    expect(keepWorktreesMs({ keep_worktrees: "36h" })).toBe(36 * 3_600_000);
  });

  test("runs of tickets in done or cancelled for keep_worktrees, once, after all their runs ended", async () => {
    await openStore({
      "DASH-1": "done",
      "DASH-2": "cancelled",
      "DASH-3": "human_review",
      "DASH-4": "done",
      "DASH-5": "done",
    });
    await store.writeRun(run("r1", "DASH-1"));
    await store.writeRun(run("r1b", "DASH-1", { kind: "review", worktree: "/home/dev/wt/r" }));
    await store.writeRun(run("r2", "DASH-2"));
    await store.writeRun(run("r3", "DASH-3"));
    // A reviewer still resting after its review: the ticket waits for it.
    await store.writeRun(run("r4", "DASH-4", { kind: "review", state: "working", ended_at: null }));
    await store.writeRun(run("r4b", "DASH-4"));
    await store.writeRun(run("r5", "DASH-5", { cleaned_at: "2026-12-07T10:00:00Z" }));
    // A run that never got a worktree or terminal has nothing to clean.
    await store.writeRun(run("r5b", "DASH-5", { state: "failed", terminal: null, worktree: null }));

    const ids = (at: number) =>
      cleanupDue(store, project(), new Date(at))
        .map((r) => r.id)
        .sort();
    expect(ids(ENTERED + 7 * DAY - 1)).toEqual([]);
    expect(ids(ENTERED + 7 * DAY)).toEqual(["r1", "r1b", "r2"]);
  });

  test("the project's keep_worktrees counts", async () => {
    await openStore({ "DASH-1": "done" }, 'keep_worktrees = "1h"\n');
    await store.writeRun(run("r1", "DASH-1"));
    expect(cleanupDue(store, project(), new Date(ENTERED + 3_600_000)).map((r) => r.id)).toEqual([
      "r1",
    ]);
  });
});

describe("cleaning up (§6.3, §7.8)", () => {
  test("removes the worktree, keeps the branch, removes the finished terminal, once", async () => {
    const origin = join(root, "origin");
    await must(["git", "init", "-q", "-b", "main", origin]);
    await must(["git", "-C", origin, "commit", "-q", "--allow-empty", "-m", "Initial commit"]);
    await openStore({ "DASH-1": "done" });
    const runtime = new FakeRuntime({ topology }).onExec((_node, argv, options) =>
      sh(argv, options.cwd),
    );
    const checkout = await prepareCheckout(runtime, {
      node: "gpu-box",
      project: project(),
      ticket: "DASH-1",
      brief: "# DASH-1\n",
    });
    const terminal = await runtime.start("gpu-box", ["claude"]);
    runtime.terminal(terminal.address).exit(0);
    await store.writeRun(
      run("r1", "DASH-1", { worktree: checkout.worktree, terminal: terminal.address }),
    );
    // The review's worktree is gone already: that's fine.
    await store.writeRun(
      run("r2", "DASH-1", {
        kind: "review",
        worktree: `${checkout.worktree}-review`,
        terminal: null,
        state: "failed",
      }),
    );

    const now = () => new Date(ENTERED + 8 * DAY);
    const options = { store, runtime, now, reachability: await reachability(runtime) };
    const cleaned = await cleanupWorktrees(options, project());
    expect(cleaned.map((r) => [r.id, r.cleaned_at])).toEqual([
      ["r1", now().toISOString()],
      ["r2", now().toISOString()],
    ]);
    expect((await sh(["test", "-e", checkout.worktree])).code).not.toBe(0);
    expect(await must(["git", "-C", checkout.clone, "worktree", "list"])).not.toContain("DASH-1");
    expect(await must(["git", "-C", checkout.clone, "branch", "--list", "board/DASH-1"])).toContain(
      "board/DASH-1",
    );
    expect(await runtime.list("gpu-box")).toEqual([]);

    // Nothing more to do.
    const calls = runtime.calls.length;
    expect(await cleanupWorktrees(options, project())).toEqual([]);
    expect(runtime.calls).toHaveLength(calls);
  });

  test("a live terminal is ended first; a terminal already gone is fine", async () => {
    await openStore({ "DASH-1": "done", "DASH-2": "done" });
    const runtime = new FakeRuntime({ topology });
    const live = await runtime.start("gpu-box", ["claude"]);
    await store.writeRun(run("r1", "DASH-1", { terminal: live.address }));
    await store.writeRun(run("r2", "DASH-2", { terminal: "gpu-box/t99" }));
    const options = {
      store,
      runtime,
      now: () => new Date(ENTERED + 8 * DAY),
      reachability: await reachability(runtime),
    };
    expect((await cleanupWorktrees(options, project())).map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(runtime.callsOf("kill").map((c) => c.terminal)).toEqual([live.address]);
    expect(await runtime.list("gpu-box")).toEqual([]);
  });

  test("an unreachable node waits; a failure is reported and tried again", async () => {
    await openStore({ "DASH-1": "done" });
    const runtime = new FakeRuntime({ topology }).onExec(() => ({
      code: 1,
      stderr: "fatal: oops",
    }));
    await store.writeRun(run("r1", "DASH-1", { terminal: null, state: "failed" }));
    const now = () => new Date(ENTERED + 8 * DAY);
    const errors: unknown[] = [];

    runtime.machine("gpu-box", "unreachable");
    const away = { store, runtime, now, reachability: await reachability(runtime) };
    expect(await cleanupWorktrees(away, project(), (e) => errors.push(e))).toEqual([]);
    expect(runtime.callsOf("exec")).toEqual([]);

    runtime.machine("gpu-box", "connected");
    const back = { store, runtime, now, reachability: await reachability(runtime) };
    expect(await cleanupWorktrees(back, project(), (e) => errors.push(e))).toEqual([]);
    expect(String(errors[0])).toContain("fatal: oops");
    expect(store.run("r1")?.cleaned_at).toBeUndefined();
  });
});
