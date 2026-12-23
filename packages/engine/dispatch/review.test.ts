/**
 * Review runs (§8.2) with a temporary data folder and the fake runtime:
 * which tickets get one, where, within `max_reviewers`, and what a failed
 * start leaves.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Review, ReviewSubmission, Run } from "@herdr-board/core";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { Dispatcher } from "./dispatcher.ts";
import { plainGit } from "./git.ts";
import { integrateOptions } from "./integrate.ts";
import { planReview, reviewNode, reviewSince, submitReview } from "./review.ts";
import { planRework } from "./rework.ts";
import { submitRun } from "./submit.ts";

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
    const line = plainGit(argv).join(" ");
    if (failOn && line.includes(failOn)) return { code: 128, stderr: "fatal: bad revision" };
    if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
    // `board/<KEY>` is at 9e8d7b6; a commit given by name is itself.
    const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
    if (commit !== undefined) {
      return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
    }
    if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
    if (line.includes("rev-list --count")) return { stdout: "2\n" };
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
    // Review runs are read-only, whatever the ticket asks for (§7.12).
    expect(reviewRuns()[0]?.permissions).toEqual({
      sets: ["readonly"],
      pre_approved: [],
      enforced: false,
    });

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
    const execs = runtime.callsOf("exec").map((c) => plainGit(c.argv).join(" "));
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
      c.op === "kill" ? `kill ${c.terminal}` : c.op === "exec" ? plainGit(c.argv).join(" ") : c.op,
    );
    const removed = calls.findIndex((c) => c.includes("worktree remove --force"));
    expect(removed).toBeGreaterThan(-1);
    expect(calls.indexOf("kill big-box/t8")).toBeGreaterThan(-1);
    expect(calls.indexOf("kill big-box/t8")).toBeLessThan(removed);
    expect(calls.indexOf("kill big-box/t9")).toBeGreaterThan(-1);
    expect(calls.indexOf("kill big-box/t9")).toBeLessThan(removed);
  });
});

/** A review run of DASH-1 in the review worktree, under way since 11:10. */
function reviewRun(id: string, terminal: string, submitted: boolean): Run {
  return {
    id,
    kind: "review",
    project: "dash",
    ticket: "DASH-1",
    profile: "reviewer",
    node: "big-box",
    terminal,
    worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1-review",
    branch: "board/DASH-1",
    base: "main@3f2c1a0",
    head: "board/DASH-1@9e8d7b6",
    state: "working",
    ...(submitted ? { submitted_at: "2026-12-01T11:20:00Z" } : {}),
    started_at: "2026-12-01T11:10:00Z",
    ended_at: null,
  };
}

describe("review slots (§7.4, §8.2)", () => {
  test("a reviewer resting after its review doesn't hold back its ticket's next round", async () => {
    await open({ "DASH-1": "agent_review" }, { ...GLOBAL, max_reviewers: 1 });
    await implemented("DASH-1");
    await store.writeRun(reviewRun("r_rev_1", "big-box/t8", true));
    // The ticket went back for rework and came back into review.
    for (const [status, at] of [
      ["in_progress", "2026-12-01T11:30:00Z"],
      ["agent_review", "2026-12-01T11:40:00Z"],
    ] as const) {
      await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status, updated: at }), "system");
    }
    const results = await dispatcher(fakeRuntime()).pass();
    expect(results.map((r) => [r.started, r.run.kind, r.run.ticket])).toEqual([
      [true, "review", "DASH-1"],
    ]);
    expect(store.run("r_rev_1")?.state).toBe("submitted");
  });

  test("another ticket's resting reviewer still counts", async () => {
    await open(
      { "DASH-1": "agent_review", "DASH-2": "agent_review" },
      { ...GLOBAL, max_reviewers: 1 },
    );
    await implemented("DASH-2");
    await store.writeRun(reviewRun("r_rev_1", "big-box/t8", true));
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "human_review" }), "system");
    expect(await dispatcher(fakeRuntime()).pass()).toEqual([]);
    expect(store.run("r_rev_1")?.state).toBe("working");
  });

  test("a reviewer whose ticket the person moved out of review ends, freeing its slot", async () => {
    await open(
      { "DASH-1": "agent_review", "DASH-2": "agent_review" },
      { ...GLOBAL, max_reviewers: 1 },
    );
    await implemented("DASH-2");
    await store.writeRun(reviewRun("r_rev_1", "big-box/t8", false));
    const runtime = fakeRuntime();
    const d = dispatcher(runtime);
    // While DASH-1 is in review, its reviewer works and DASH-2 waits.
    expect(await d.pass()).toEqual([]);
    expect(store.run("r_rev_1")?.state).toBe("working");

    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "human_review" }), "human");
    const results = await d.pass();
    expect(store.run("r_rev_1")).toMatchObject({ state: "cancelled", ended_at: NOW.toISOString() });
    expect(runtime.callsOf("kill").map((c) => c.terminal)).toEqual(["big-box/t8"]);
    expect(results.map((r) => [r.started, r.run.ticket])).toEqual([[true, "DASH-2"]]);
  });

  test("a reviewer resting after its review is left to finish when its ticket moves on", async () => {
    await open({ "DASH-1": "done" });
    await store.writeRun(reviewRun("r_rev_1", "big-box/t8", true));
    const runtime = fakeRuntime();
    await dispatcher(runtime).pass();
    expect(store.run("r_rev_1")?.state).toBe("working");
    expect(runtime.callsOf("kill")).toEqual([]);
  });
});

const ACCEPTED: ReviewSubmission = {
  verdict: "pass",
  risk: "low",
  criteria: [],
  findings: [],
};

/** A rejected review of DASH-1, round `round`, submitted at `submitted`. */
function rejected(round: number, submitted = "2026-12-01T11:30:00Z"): (n: number) => Review {
  return () => ({
    ticket: "DASH-1",
    round,
    run: `r_rev_${round}`,
    profile: "reviewer",
    base: "main@3f2c1a0",
    head: "board/DASH-1@9e8d7b6",
    verdict: "reject",
    risk: "med",
    criteria: [],
    findings: [{ severity: "major", file: "src/a.ts", line: 3, title: "Off by one" }],
    submitted,
  });
}

const implementRuns = (): Run[] => store.runs().filter((r) => r.kind === "implement");

describe("rework runs (§8.3)", () => {
  test("a rejected ticket gets one rework run, with the same profile, node and worktree", async () => {
    await open(
      { "DASH-1": "in_progress" },
      { ...GLOBAL, agents: { careful: { argv: ["careful"] } } },
    );
    await store.writeRun({
      id: "r_impl_DASH-1",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "careful",
      node: "big-box",
      terminal: "big-box/t1",
      worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1",
      branch: "board/DASH-1",
      // Its agent still rests in the worktree after submitting (§7.8).
      state: "working",
      submitted_at: "2026-12-01T11:00:00Z",
      head: "board/DASH-1@9e8d7b6",
      started_at: "2026-12-01T10:00:00Z",
      ended_at: null,
    });
    await store.addReview("dash", "DASH-1", rejected(1), "agent:r_rev_1");
    const runtime = fakeRuntime();
    const d = dispatcher(runtime);
    const results = await d.pass();
    expect(results.map((r) => [r.started, r.run.kind, "error" in r ? r.error : ""])).toEqual([
      [true, "implement", ""],
    ]);
    const rework = results[0]?.run as Run;
    expect(rework).toMatchObject({
      profile: "careful",
      node: "big-box",
      worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1",
      state: "working",
    });
    // The resting agent ended as submitted, before the new one started.
    expect(store.run("r_impl_DASH-1")).toMatchObject({ state: "submitted" });
    const ops = runtime.calls.map((c) => (c.op === "kill" ? `kill ${c.terminal}` : c.op));
    expect(ops.indexOf("kill big-box/t1")).toBeLessThan(ops.indexOf("start"));
    // The ticket didn't move, and its brief has the findings.
    expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
    const brief = runtime
      .callsOf("exec")
      .map((c) => plainGit(c.argv).join(" "))
      .find((l) => l.includes("# DASH-1: Ticket DASH-1"));
    expect(brief).toContain("Latest review (round 1: reject)");
    expect(brief).toContain("Off by one");

    // One per rejected round, even once it has ended.
    await store.updateRun(rework.id, (r) => ({
      ...r,
      state: "failed",
      ended_at: NOW.toISOString(),
    }));
    expect(await d.pass()).toEqual([]);
    expect(implementRuns()).toHaveLength(2);
  });

  test("a rework run keeps to max_agents and waits for an unreachable node", async () => {
    await open({ "DASH-1": "in_progress" }, { ...GLOBAL, max_agents: 1 });
    await implemented("DASH-1");
    await store.addReview("dash", "DASH-1", rejected(1), "agent:r_rev_1");
    await store.writeRun({
      ...reviewRun("r_other", "gpu-box/t3", false),
      kind: "implement",
      ticket: "DASH-9",
      node: "gpu-box",
    });
    const runtime = fakeRuntime();
    expect(await dispatcher(runtime).pass()).toEqual([]);

    await store.updateRun("r_other", (r) => ({
      ...r,
      state: "cancelled",
      ended_at: NOW.toISOString(),
    }));
    runtime.machine("big-box", "unreachable");
    expect(await dispatcher(runtime).pass()).toEqual([]);
    runtime.machine("big-box", "connected");
    const project = store.project("dash");
    if (!project) throw new Error("no project");
    const reachability = await new NodesService(topology, runtime, { now: () => NOW }).check();
    expect(planRework(store, project, { topology, reachability })?.ticket.key).toBe("DASH-1");
  });

  test("no rework run after the last round, or for a ticket set to agent: never", async () => {
    await open({ "DASH-1": "human_review", "DASH-2": "in_progress" });
    await implemented("DASH-1");
    for (let round = 1; round <= 3; round++) {
      await store.addReview("dash", "DASH-1", rejected(round), "agent:r_rev");
    }
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "in_progress" }), "human");
    await store.updateTicket("dash", "DASH-2", (t) => ({ ...t, agent: "never" }), "human");
    expect(await dispatcher(fakeRuntime()).pass()).toEqual([]);
  });

  // M16.3: planRework doesn't ask permissionWait yet, so a ticket that asks
  // for a set needing sign-off gets its rework run without it. §7.12 says it
  // waits for the person's sign-off, as a new run does (§7.1 rule 5).
  test.todo("a rework run waits for the sign-off of a set its ticket asks for (§7.12, M16.3)");
});

describe("the review loop end to end (plan M6 flowchart)", () => {
  /** The time now: each step is a minute after the one before. */
  let clock = NOW;
  const tick = (): Date => {
    clock = new Date(clock.getTime() + 60_000);
    return clock;
  };
  /** A dispatcher whose passes each happen a minute later. */
  function clocked(runtime: FakeRuntime): Dispatcher {
    clock = NOW;
    return new Dispatcher({
      store,
      runtime,
      nodes: new NodesService(topology, runtime, { now: () => clock }),
      configDir,
      engineUrl: "http://127.0.0.1:7317",
      now: tick,
      onError: () => {},
      delivery: { timeoutMs: 200 },
    });
  }
  /** Submits DASH-1's open implementation run, as `board submit` does. */
  async function submitImplementation(runtime: FakeRuntime): Promise<void> {
    const run = implementRuns().find((r) => r.submitted_at === undefined) as Run;
    await submitRun(store, runtime, run, "DASH-1", "Done", tick());
    // Its agent goes idle and the tracker ends it (§7.8).
    await store.updateRun(run.id, (r) => ({
      ...r,
      state: "submitted",
      ended_at: tick().toISOString(),
    }));
  }
  /** Submits DASH-1's open review run, as `board review submit` does. */
  async function review(runtime: FakeRuntime, body: Partial<ReviewSubmission>) {
    const run = reviewRuns().find((r) => r.submitted_at === undefined) as Run;
    return submitReview(
      store,
      integrateOptions(store, runtime, topology),
      run,
      "DASH-1",
      { ...ACCEPTED, ...body },
      tick(),
    );
  }

  test("reject, rework, then a low-risk pass closes the ticket under policy risk", async () => {
    await open({ "DASH-1": "refined" });
    const runtime = fakeRuntime();
    const d = clocked(runtime);
    await d.pass();
    expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
    await submitImplementation(runtime);
    expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");

    await d.pass();
    expect(reviewRuns()).toHaveLength(1);
    const first = await review(runtime, {
      verdict: "reject",
      risk: "med",
      findings: [{ severity: "major", title: "Off by one" }],
    });
    expect(first.ticket.status).toBe("in_progress");

    // The rework run starts, with the findings; the first reviewer rests.
    await d.pass();
    expect(implementRuns()).toHaveLength(2);
    await submitImplementation(runtime);
    expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");

    // Round 2 replaces the resting reviewer and passes.
    await d.pass();
    expect(reviewRuns()).toHaveLength(2);
    const second = await review(runtime, { verdict: "pass", risk: "low" });
    expect(second.review.round).toBe(2);
    expect(second.ticket.status).toBe("done");
    expect(inboxItems(store, clock).map((i) => i.kind)).toContain("auto_done");
    // Nothing more starts.
    expect(await d.pass()).toEqual([]);
  });

  test("rejected in every round, the ticket goes to human review with review_exhausted", async () => {
    await open({ "DASH-1": "refined" }, { ...GLOBAL, review: { max_rounds: 2 } });
    const runtime = fakeRuntime();
    const d = clocked(runtime);
    await d.pass();
    for (let round = 1; round <= 2; round++) {
      await submitImplementation(runtime);
      await d.pass();
      const result = await review(runtime, {
        verdict: "reject",
        findings: [{ severity: "blocker", title: "No" }],
      });
      expect(result.ticket.status).toBe(round < 2 ? "in_progress" : "human_review");
      await d.pass();
    }
    expect(implementRuns()).toHaveLength(2);
    expect(
      inboxItems(store, NOW)
        .filter((i) => i.ticket === "DASH-1")
        .map((i) => i.kind),
    ).toEqual(["review_exhausted"]);
  });
});
