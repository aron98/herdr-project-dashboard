/**
 * Review runs (§8.2) with a temporary data folder and the fake runtime:
 * which tickets get one, where, within `max_reviewers`, and what a failed
 * start leaves.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { Dispatcher } from "./dispatcher.ts";
import { planReview, reviewNode, reviewSince } from "./review.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const GLOBAL: GlobalConfig = {
  default_node: "gpu-box",
  nodes: {
    self: { roles: ["control"] },
    "gpu-box": { roles: ["worker"] },
    "big-box": { roles: ["worker"] },
  },
};
const topology = Topology.fromConfig(GLOBAL);

let dir: string;
let configDir: string;
let store: Store;

beforeEach(async () => {
  dir = await tempDir();
  configDir = await tempDir();
});
afterEach(async () => {
  await store?.close();
  await removeDir(dir);
  await removeDir(configDir);
});

async function open(statuses: Record<string, string>, global: GlobalConfig = GLOBAL) {
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
  );
  for (const [key, status] of Object.entries(statuses)) {
    await writeFile(
      join(dir, `projects/dash/tickets/${key}.md`),
      [
        "---",
        `key: ${key}`,
        "type: task",
        `title: Ticket ${key}`,
        `status: ${status}`,
        "created: 2026-11-30T10:00:00Z",
        "updated: 2026-11-30T10:00:00Z",
        "---",
        "Do it.",
        "",
      ].join("\n"),
    );
  }
  store = await Store.open({ dataDir: dir, global, watch: false });
}

/** The implementation run that submitted the ticket, on `node`, with the commit it submitted. */
async function implemented(ticket: string, node = "big-box", head?: string): Promise<void> {
  await store.writeRun({
    id: `r_impl_${ticket}`,
    kind: "implement",
    project: "dash",
    ticket,
    profile: "implementer",
    node,
    terminal: `${node}/t1`,
    worktree: `/home/dev/wt/${ticket}`,
    branch: `board/${ticket}`,
    state: "submitted",
    submitted_at: "2026-12-01T11:00:00Z",
    ...(head === undefined ? {} : { head: `board/${ticket}@${head}` }),
    started_at: "2026-12-01T10:00:00Z",
    ended_at: "2026-12-01T11:01:00Z",
  });
}

function fakeRuntime(failOn?: string): FakeRuntime {
  return new FakeRuntime({ topology }).onExec((_node, argv) => {
    const line = argv.join(" ");
    if (failOn && line.includes(failOn)) return { code: 128, stderr: "fatal: bad revision" };
    if (argv[0] === "sh" && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
    // `board/<KEY>` is at 9e8d7b6; a commit given by name is itself.
    const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
    if (commit !== undefined) {
      return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
    }
    if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
    return {};
  });
}

function dispatcher(runtime: FakeRuntime): Dispatcher {
  return new Dispatcher({
    store,
    runtime,
    nodes: new NodesService(topology, runtime, { now: () => NOW }),
    configDir,
    engineUrl: "http://127.0.0.1:7317",
    now: () => NOW,
    onError: () => {},
    delivery: { timeoutMs: 200 },
  });
}

const reviewRuns = (): Run[] => store.runs().filter((r) => r.kind === "review");

describe("review runs (§8.2)", () => {
  test("a ticket in Agent review gets one review run, on its implementation run's node", async () => {
    await open({ "DASH-1": "agent_review", "DASH-2": "in_progress" });
    await implemented("DASH-1");
    const runtime = fakeRuntime();
    const d = dispatcher(runtime);
    const results = await d.pass();
    expect(results.map((r) => [r.started, r.run.kind, r.run.ticket])).toEqual([
      [true, "review", "DASH-1"],
    ]);
    expect(reviewRuns()).toHaveLength(1);
    expect(reviewRuns()[0]).toMatchObject({
      profile: "reviewer",
      node: "big-box",
      state: "working",
      worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1-review",
      base: "main@3f2c1a0",
      head: "board/DASH-1@9e8d7b6",
    });
    expect(runtime.callsOf("start")[0]?.node).toBe("big-box");
    expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");

    // Later passes start no second one, even once it has ended.
    await d.pass();
    await store.updateRun(reviewRuns()[0]?.id as string, (r) => ({
      ...r,
      state: "failed",
      ended_at: NOW.toISOString(),
    }));
    await d.pass();
    expect(reviewRuns()).toHaveLength(1);
  });

  test("the profile is the review effect's", async () => {
    await open({ "DASH-1": "agent_review" });
    await writeFile(
      join(dir, "projects/dash/project.toml"),
      'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n[agents.strict]\nargv = ["strict-agent"]\n',
    );
    await writeFile(
      join(dir, "projects/dash/workflow.toml"),
      [
        "[[states]]",
        'id = "todo"',
        'name = "To do"',
        'category = "todo"',
        "[[states]]",
        'id = "agent_review"',
        'name = "Agent review"',
        'category = "review"',
        'on_enter = [{ effect = "review", profile = "strict" }]',
        "[[states]]",
        'id = "done"',
        'name = "Done"',
        'category = "done"',
        "[[transitions]]",
        'from = "todo"',
        'to = "agent_review"',
        'actor = ["human"]',
        "[[transitions]]",
        'from = "agent_review"',
        'to = "done"',
        'actor = ["human"]',
        "",
      ].join("\n"),
    );
    await store.close();
    store = await Store.open({ dataDir: dir, global: GLOBAL, watch: false });
    const runtime = fakeRuntime();
    await dispatcher(runtime).pass();
    expect(store.problems()).toEqual([]);
    expect(reviewRuns()[0]?.profile).toBe("strict");
    // Without an implementation run, the node is chosen as for one (§7.3).
    expect(reviewRuns()[0]?.node).toBe("gpu-box");
    expect(runtime.callsOf("start")[0]?.argv[0]).toBe("strict-agent");
  });

  test("review runs keep to max_reviewers, apart from max_agents", async () => {
    await open(
      { "DASH-1": "agent_review", "DASH-2": "agent_review", "DASH-3": "agent_review" },
      { ...GLOBAL, max_reviewers: 2, max_agents: 1 },
    );
    for (const key of ["DASH-1", "DASH-2", "DASH-3"]) await implemented(key);
    const results = await dispatcher(fakeRuntime()).pass();
    expect(results.map((r) => r.run.ticket)).toEqual(["DASH-1", "DASH-2"]);
    expect(reviewRuns().map((r) => r.ticket)).toEqual(["DASH-1", "DASH-2"]);
  });

  test("a ticket whose node is unreachable waits", async () => {
    await open({ "DASH-1": "agent_review" });
    await implemented("DASH-1");
    const runtime = fakeRuntime();
    runtime.machine("big-box", "unreachable");
    const d = dispatcher(runtime);
    expect(await d.pass()).toEqual([]);
    expect(reviewRuns()).toEqual([]);

    runtime.machine("big-box", "connected");
    const nodes = new NodesService(topology, runtime, { now: () => NOW });
    const reachability = await nodes.check();
    const project = store.project("dash");
    if (!project) throw new Error("no project");
    expect(planReview(store, project, { topology, reachability })?.ticket.key).toBe("DASH-1");
    expect(reviewNode(store, project, store.ticket("dash", "DASH-1") as never)).toBe("big-box");
  });

  test("a failed start fails the run, the ticket stays and the inbox says why", async () => {
    await open({ "DASH-1": "agent_review" });
    await implemented("DASH-1");
    const results = await dispatcher(fakeRuntime("^{commit}")).pass();
    expect(results[0]).toMatchObject({ started: false });
    const run = reviewRuns()[0];
    expect(run?.state).toBe("failed");
    expect(run?.error).toContain("bad revision");
    expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");
    expect(
      inboxItems(store, NOW).find((i) => i.kind === "agent_stopped" && i.ticket === "DASH-1"),
    ).toBeDefined();
  });

  test("the review reads the commit the implementation submitted, not the branch's later head", async () => {
    await open({ "DASH-1": "agent_review" });
    await implemented("DASH-1", "big-box", "c0ffee1");
    const runtime = fakeRuntime();
    await dispatcher(runtime).pass();
    expect(reviewRuns()[0]?.head).toBe("board/DASH-1@c0ffee1");
    const execs = runtime.callsOf("exec").map((c) => c.argv.join(" "));
    expect(execs.some((l) => l.endsWith("rev-parse --verify c0ffee1^{commit}"))).toBe(true);
    expect(execs.some((l) => l.endsWith("-review c0ffee1"))).toBe(true);
    expect(execs.some((l) => l.includes("refs/heads/board/DASH-1"))).toBe(false);
  });

  test("without a record of entering the state, editing the ticket starts no other review run", async () => {
    await open({ "DASH-1": "agent_review" });
    await implemented("DASH-1");
    const project = store.project("dash");
    if (!project) throw new Error("no project");
    expect(store.enteredAt("dash", "DASH-1")).toBeUndefined();
    // The latest submission stands in for the entry.
    expect(reviewSince(store, project, store.ticket("dash", "DASH-1") as never)).toBe(
      "2026-12-01T11:00:00Z",
    );
    const d = dispatcher(fakeRuntime());
    await d.pass();
    expect(reviewRuns()).toHaveLength(1);

    // An edit moves `updated` past the review run's start, but not the state.
    await store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({ ...t, title: "Renamed", updated: "2026-12-02T09:00:00Z" }),
      "human",
    );
    await d.pass();
    expect(reviewRuns()).toHaveLength(1);
  });

  test("a new round ends the earlier review runs still resting in the review worktree", async () => {
    await open({ "DASH-1": "agent_review" }, { ...GLOBAL, max_reviewers: 3 });
    await implemented("DASH-1");
    const earlier = (id: string, terminal: string, submitted: boolean): Run => ({
      id,
      kind: "review",
      project: "dash",
      ticket: "DASH-1",
      profile: "reviewer",
      node: "big-box",
      terminal,
      worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1-review",
      branch: "board/DASH-1",
      state: "working",
      ...(submitted ? { submitted_at: "2026-12-01T11:20:00Z" } : {}),
      started_at: "2026-12-01T11:10:00Z",
      ended_at: null,
    });
    // One reviewer rests after its review (§7.8); one never submitted.
    await store.writeRun(earlier("r_rev_1", "big-box/t8", true));
    await store.writeRun(earlier("r_rev_2", "big-box/t9", false));
    // The ticket went back for rework and was submitted again.
    await store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({ ...t, status: "in_progress", updated: "2026-12-01T11:30:00Z" }),
      "human",
    );
    await store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({ ...t, status: "agent_review", updated: "2026-12-01T11:40:00Z" }),
      "human",
    );
    const runtime = fakeRuntime();
    const results = await dispatcher(runtime).pass();
    expect(results.map((r) => [r.started, r.run.kind])).toEqual([[true, "review"]]);

    expect(store.run("r_rev_1")).toMatchObject({
      state: "submitted",
      ended_at: NOW.toISOString(),
    });
    expect(store.run("r_rev_2")).toMatchObject({
      state: "cancelled",
      ended_at: NOW.toISOString(),
    });
    // Both agents were ended before their folder was removed.
    const calls = runtime.calls.map((c) =>
      c.op === "kill" ? `kill ${c.terminal}` : c.op === "exec" ? c.argv.join(" ") : c.op,
    );
    const removed = calls.findIndex((c) => c.includes("worktree remove --force"));
    expect(removed).toBeGreaterThan(-1);
    expect(calls.indexOf("kill big-box/t8")).toBeGreaterThan(-1);
    expect(calls.indexOf("kill big-box/t8")).toBeLessThan(removed);
    expect(calls.indexOf("kill big-box/t9")).toBeGreaterThan(-1);
    expect(calls.indexOf("kill big-box/t9")).toBeLessThan(removed);
  });
});
