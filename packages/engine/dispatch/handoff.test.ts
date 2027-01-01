/**
 * Usage limits and hand-offs (§7.11), with a temporary data folder, the fake
 * runtime, the run tracker and the dispatcher: a run whose agent shows its
 * harness's limit message is handed off to the next account, in the same
 * worktree, with a note; while no account fits, it waits, and the inbox
 * shows `accounts_exhausted` with the earliest reset.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type GlobalConfig,
  GlobalConfigSchema,
  type ListedRun,
  latestImplementationRun,
  type Run,
} from "@herdr-board/core";
import { type ExecHandler, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Router } from "../api/router.ts";
import { runRoutes } from "../api/runs.ts";
import { type ApiContext, createHandler } from "../api/server.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { REMOVE_FILES } from "../sandbox/run-files.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { cancelRun, RunActionError, restartRun, takeOver } from "./actions.ts";
import { Dispatcher } from "./dispatcher.ts";
import { plainGit } from "./git.ts";
import { checkLimit, pendingHandoffs } from "./handoff.ts";
import { PLANNER_PROFILE } from "./plan.ts";
import { RunTracker } from "./tracker.ts";

/** 12:00 UTC; the node's clock is at UTC (`utcOffset` below). */
const NOW = new Date("2026-12-18T12:00:00Z");
const URL = "http://127.0.0.1:7317";
const topology = Topology.fromConfig({});

const POOL = GlobalConfigSchema.parse({
  accounts: {
    company: {
      provider: "anthropic",
      kind: "subscription",
      harness: "claude",
      env: { CLAUDE_CONFIG_DIR: "~/.claude-company" },
    },
    personal: {
      provider: "anthropic",
      kind: "subscription",
      harness: "claude",
      limits: ["7d", "5h"],
    },
  },
  pool: { order: ["company", "personal"] },
  tiers: {
    light: { anthropic: { model: "claude-haiku-5-5" } },
    standard: { anthropic: { model: "claude-sonnet-5-5", effort: "high" } },
    strong: { anthropic: { model: "claude-opus-5-5", effort: "high" } },
  },
});

let dir: string;
let configDir: string;
let store: Store;
let tracker: RunTracker | undefined;
let clock: Date;
/** The stop grace; by default no test reaches its end. */
let graceMs: number;

beforeEach(async () => {
  dir = await tempDir();
  configDir = await tempDir();
  clock = NOW;
  graceMs = 120_000;
});
afterEach(async () => {
  await tracker?.stop();
  tracker = undefined;
  await store?.close();
  await removeDir(dir);
  await removeDir(configDir);
});

async function open(
  tickets: Record<string, string[]>,
  global: GlobalConfig = POOL,
  settings = "",
): Promise<void> {
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n${settings}`,
  );
  for (const [key, fields] of Object.entries(tickets)) {
    await writeFile(
      join(dir, `projects/dash/tickets/${key}.md`),
      [
        "---",
        `key: ${key}`,
        "type: task",
        `title: Ticket ${key}`,
        ...(fields.some((f) => f.startsWith("status:")) ? [] : ["status: refined"]),
        ...fields,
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

/** Answers what checkout asks of the node. */
const answers: ExecHandler = (_node, argv) => {
  const line = plainGit(argv).join(" ");
  if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
  const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
  if (commit !== undefined) {
    return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
  }
  if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
  if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
  if (line.includes("rev-parse --verify")) return { code: 1 };
  if (line.includes("rev-list --count")) return { stdout: "1\n" };
  return {};
};

interface Engine {
  runtime: FakeRuntime;
  dispatcher: Dispatcher;
  tracker: RunTracker;
}

/** The dispatcher and the tracker as `main.ts` wires them, on the fake runtime. */
async function engine(errors: string[] = []): Promise<Engine> {
  const runtime = new FakeRuntime({ topology }).onExec(answers);
  const dispatcher = new Dispatcher({
    store,
    runtime,
    nodes: new NodesService(topology, runtime, { now: () => clock }),
    configDir,
    engineUrl: URL,
    now: () => clock,
    onError: (error) => void errors.push((error as Error).message),
    delivery: { timeoutMs: 200 },
  });
  return { runtime, dispatcher, tracker: await track(runtime) };
}

/** A run tracker that follows `runtime`, started: its first snapshot reconciles. */
async function track(runtime: FakeRuntime): Promise<RunTracker> {
  tracker = new RunTracker({
    store,
    runtime,
    topology,
    now: () => clock,
    reconnectMs: 5,
    stopGraceMs: () => graceMs,
    onError: () => {},
    limitCheck: async (run, terminal, seen) =>
      (await checkLimit(
        { store, runtime, now: () => clock, utcOffset: () => 0, onLimit: () => {} },
        run,
        terminal,
        seen,
      )) !== undefined,
  });
  await tracker.start();
  return tracker;
}

/** The agent of `run` works, prints `text` and comes to rest. */
async function rests(e: Engine, run: Run, text: string): Promise<void> {
  const terminal = e.runtime.terminal(run.terminal as string);
  terminal.status("working");
  terminal.print(text);
  terminal.status("idle");
  await e.runtime.settle();
  await e.tracker.idle();
}

/** The ticket's runs as `GET /v1/tickets/:key/runs` lists them. */
async function listedRuns(key: string): Promise<ListedRun[]> {
  const router = new Router();
  runRoutes(router, { store, now: () => clock } as unknown as ApiContext);
  const response = await createHandler(
    router,
    "test-token-0123456789",
  )(
    new Request(`${URL}/v1/tickets/${key}/runs`, {
      headers: { Authorization: "Bearer test-token-0123456789" },
    }),
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { runs: ListedRun[] }).runs;
}

/** The text written into the worktree's `.board/ticket.md` by the last checkout of `run`. */
function briefOf(e: Engine): string {
  const writes = e.runtime
    .callsOf("exec")
    .filter((c) => c.argv.some((a) => a === ".board/ticket.md"));
  return writes.at(-1)?.argv.at(-1) ?? "";
}

/** Claude Code's own message, under the agent's prompt. */
const LIMIT = "❯ Do it.\n  ⎿  5-hour limit reached ∙ resets 3pm";

describe("a run that hits a usage limit (§7.11)", () => {
  test("is handed off to the next account in the same worktree, with a note", async () => {
    await open({ "DASH-1": [] });
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    const old = first?.run as Run;
    expect(old).toMatchObject({ account: "company", state: "working" });

    await rests(e, old, `● Working on it\n\n${LIMIT}\n> `);
    // Stopped at once, without the stop grace, recording the limit; its agent is killed.
    expect(store.run(old.id)).toMatchObject({
      state: "stopped",
      limit: { account: "company", reason: "session", until: "2026-12-18T15:00:00.000Z" },
    });
    expect(e.runtime.callsOf("kill").map((c) => c.terminal)).toEqual([old.terminal as string]);
    expect(store.accounts.marks(clock)).toEqual([
      { account: "company", until: "2026-12-18T15:00:00.000Z" },
    ]);
    // No agent_stopped: its hand-off stands for it.
    expect(inboxItems(store, clock)).toEqual([]);
    // Not waiting for an account: the next pass starts it.
    expect(await listedRuns("DASH-1")).toMatchObject([{ handoff_wait: { until: null } }]);
    expect(pendingHandoffs(store, store.project("dash") as never).map((r) => r.id)).toEqual([
      old.id,
    ]);

    const [handoff] = await e.dispatcher.pass();
    const next = handoff?.run as Run;
    expect(next).toMatchObject({
      kind: "implement",
      ticket: "DASH-1",
      state: "working",
      account: "personal",
      model: "claude-sonnet-5-5",
      tier: "standard",
      node: old.node,
      worktree: old.worktree,
      branch: old.branch,
      profile: old.profile,
      handed_off_from: old.id,
    });
    expect(store.run(old.id)?.handed_off_to).toBe(next.id);
    // The ticket didn't move, and the run isn't pending any more.
    expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
    expect(pendingHandoffs(store, store.project("dash") as never)).toEqual([]);

    // The task and .board/ticket.md carry the note; nothing of the old transcript.
    const task = e.runtime.callsOf("start").at(-1)?.argv.at(-1) ?? "";
    expect(task).toContain("## Hand-off");
    expect(task).toContain("the account `company` with the model `claude-sonnet-5-5`");
    expect(task).toContain("Continue from there rather than starting over.");
    expect(task).not.toContain("Working on it");
    const brief = briefOf(e);
    expect(brief).toContain("## Hand-off");
    expect(brief).toContain("commits on `board/DASH-1` beyond the base");
    // The new run has the account's env, not the old one's.
    expect(e.runtime.callsOf("start").at(-1)?.options.env?.CLAUDE_CONFIG_DIR).toBe(undefined);
  });

  test("a run without a limit message stops after the grace as before; a submitted one isn't read", async () => {
    await open({ "DASH-1": [], "DASH-2": [] });
    const e = await engine();
    const [one, two] = await e.dispatcher.pass();
    await rests(e, one?.run as Run, "● All done, but I forgot to submit.\n> ");
    expect(store.run(one?.run.id as string)?.state).toBe("working");
    expect(store.run(one?.run.id as string)?.limit).toBe(undefined);

    const submitted = await store.updateRun(two?.run.id as string, (r) => ({
      ...r,
      submitted_at: clock.toISOString(),
    }));
    await rests(e, submitted, LIMIT);
    expect(store.run(submitted.id)?.limit).toBe(undefined);
    expect(store.accounts.marks(clock)).toEqual([]);
  });

  test("a blocked agent and an ended terminal are read too", async () => {
    await open({ "DASH-1": [], "DASH-2": [] });
    const e = await engine();
    const [one, two] = await e.dispatcher.pass();
    const blocked = e.runtime.terminal(one?.run.terminal as string);
    blocked.print("API Error: 429 Too Many Requests");
    blocked.status("blocked");
    const ended = e.runtime.terminal(two?.run.terminal as string);
    ended.print("Weekly limit reached ∙ resets Dec 20, 9am");
    ended.exit(1);
    await e.runtime.settle();
    await e.tracker.idle();
    expect(store.run(one?.run.id as string)?.limit).toEqual({
      account: "company",
      reason: "rate",
      until: "2026-12-18T12:15:00.000Z",
    });
    expect(store.run(two?.run.id as string)?.limit).toEqual({
      account: "company",
      reason: "weekly",
      until: "2026-12-20T09:00:00.000Z",
    });
    // The mark that lasts longer stands.
    expect(store.accounts.marks(clock)).toEqual([
      { account: "company", until: "2026-12-20T09:00:00.000Z" },
    ]);
  });
});

/** A real screen of Claude Code 2.1.355 (test/fixtures/claude-screens). */
const screen = (name: string) =>
  readFile(join(import.meta.dir, "../../../test/fixtures/claude-screens", `${name}.txt`), "utf8");

describe("Claude Code's real screens (§7.11)", () => {
  // The third review's case (#276): an open task list below the message.
  test.each(["tasks", "tasks-start-hint", "tasks-under-text"])(
    "%s: the account is marked and the run handed off",
    async (name) => {
      await open({ "DASH-1": [] });
      const e = await engine();
      const [first] = await e.dispatcher.pass();
      const old = first?.run as Run;
      await rests(e, old, await screen(`limit/${name}`));
      // "resets 3:18pm (Europe/Berlin)", or 3:17pm on another capture.
      const [mark] = store.accounts.marks(clock);
      expect(mark?.account).toBe("company");
      expect(mark?.until).toMatch(/^2026-12-18T14:\d\d:00\.000Z$/);
      expect(store.run(old.id)).toMatchObject({
        state: "stopped",
        limit: { account: "company", reason: "session", until: mark?.until },
      });
      expect(inboxItems(store, clock)).toEqual([]);
      const [next] = await e.dispatcher.pass();
      expect(next?.run).toMatchObject({
        ticket: "DASH-1",
        account: "personal",
        worktree: old.worktree,
        branch: old.branch,
        handed_off_from: old.id,
      });
      expect(store.run(old.id)?.handed_off_to).toBe(next?.run.id as string);
    },
  );

  test("a screen drawn only after the agent came to rest is read as the stop grace ends", async () => {
    graceMs = 40;
    await open({ "DASH-1": [], "DASH-2": [] });
    const e = await engine();
    const [one, two] = await e.dispatcher.pass();
    await rests(e, one?.run as Run, "❯ Do it.\n\n✢ Working… (3s)\n");
    e.runtime.terminal(one?.run.terminal as string).print(await screen("limit/tasks"));
    await rests(e, two?.run as Run, await screen("none/done"));
    for (let i = 0; i < 100 && store.run(two?.run.id as string)?.state === "working"; i++) {
      await Bun.sleep(10);
    }
    await e.tracker.idle();
    expect(store.run(one?.run.id as string)).toMatchObject({
      state: "stopped",
      limit: { account: "company", reason: "session" },
    });
    // The one without a limit stops as before.
    expect(store.run(two?.run.id as string)?.state).toBe("stopped");
    expect(store.run(two?.run.id as string)?.limit).toBe(undefined);
    expect(inboxItems(store, clock).map((i) => [i.kind, i.ticket])).toEqual([
      ["agent_stopped", "DASH-2"],
    ]);
  });

  test("read again after its reset passed, it marks nothing; one still ahead keeps its day", async () => {
    graceMs = 40;
    await open({ "DASH-1": [], "DASH-2": [] });
    const e = await engine();
    const [one, two] = await e.dispatcher.pass();
    const [a, b] = [one?.run as Run, two?.run as Run];
    clock = new Date("2026-12-18T14:59:00Z");
    await rests(e, a, "✢ Working…");
    await rests(e, b, "✢ Working…");
    e.runtime.terminal(a.terminal as string).print(LIMIT);
    // 9am passed before the agent came to rest, so it is tomorrow's.
    e.runtime
      .terminal(b.terminal as string)
      .print("❯ Do it.\n  ⎿  Weekly limit reached ∙ resets 9am");
    clock = new Date("2026-12-18T15:01:00Z");
    for (let i = 0; i < 100 && store.run(b.id)?.state === "working"; i++) await Bun.sleep(10);
    await e.tracker.idle();
    expect(store.run(a.id)?.limit?.until).toBe("2026-12-18T15:00:00.000Z");
    expect(store.run(b.id)?.limit?.until).toBe("2026-12-19T09:00:00.000Z");
    expect(store.accounts.marks(clock)).toEqual([
      { account: "company", until: "2026-12-19T09:00:00.000Z" },
    ]);
  });
});

describe("a hand-off never goes straight back to the account that ran out (§7.11)", () => {
  /** The company account has a weekly window beside the short one, as in the review's loop. */
  const WEEKLY = GlobalConfigSchema.parse({
    ...POOL,
    accounts: {
      ...POOL.accounts,
      company: { ...POOL.accounts?.company, limits: ["5h", "7d"] },
    },
  });

  test("a fresh weekly limit whose time passed today marks the account until tomorrow", async () => {
    clock = new Date("2026-12-18T10:00:00Z");
    await open({ "DASH-1": [] }, WEEKLY);
    const e = await engine();
    // The review's loop: each run on the company account shows its limit.
    const accounts: (string | undefined)[] = [];
    let [result] = await e.dispatcher.pass();
    for (let round = 0; round < 6 && result !== undefined; round++) {
      accounts.push(result.run.account);
      if (result.run.account !== "company") break;
      await rests(e, result.run, "❯ Do it.\n  ⎿  Weekly limit reached ∙ resets 9am\n> ");
      [result] = await e.dispatcher.pass();
    }
    expect(accounts).toEqual(["company", "personal"]);
    expect(store.accounts.marks(clock)).toEqual([
      { account: "company", until: "2026-12-19T09:00:00.000Z" },
    ]);
  });

  test("a limit read late whose reset passed marks nothing, and still goes to the next account", async () => {
    await open({ "DASH-1": [] }, WEEKLY);
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    const old = first?.run as Run;
    // The engine is down while the agent hits its limit, until after the reset.
    await e.tracker.stop();
    const terminal = e.runtime.terminal(old.terminal as string);
    terminal.print(LIMIT);
    terminal.status("idle");
    await e.runtime.settle();
    clock = new Date("2026-12-18T15:30:00Z");
    await track(e.runtime);
    expect(store.run(old.id)?.limit?.until).toBe("2026-12-18T15:00:00.000Z");
    expect(store.accounts.marks(clock)).toEqual([]);
    const [next] = await e.dispatcher.pass();
    expect(next?.run).toMatchObject({ account: "personal", handed_off_from: old.id });
  });

  test("whatever the recorded reset: alone in the pool, the account gets it back after 15 minutes", async () => {
    const { personal: _, ...company } = POOL.accounts ?? {};
    await open(
      { "DASH-1": [] },
      GlobalConfigSchema.parse({ ...POOL, accounts: company, pool: { order: ["company"] } }),
    );
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    await store.updateRun(first?.run.id as string, (r) => ({
      ...r,
      state: "stopped",
      ended_at: clock.toISOString(),
      limit: { account: "company", reason: "weekly", until: "2026-12-18T09:00:00.000Z" },
    }));
    expect(await e.dispatcher.pass()).toEqual([]);
    expect(store.accounts.waiting()).toMatchObject([
      { run: first?.run.id, handoff: true, until: "2026-12-18T12:15:00.000Z" },
    ]);
    clock = new Date("2026-12-18T12:15:00Z");
    const [next] = await e.dispatcher.pass();
    expect(next?.run).toMatchObject({ account: "company", handed_off_from: first?.run.id });
  });
});

describe("a hand-off that can't start is reported (§7.11)", () => {
  test("no account could ever take it: once, not every pass", async () => {
    await open({ "DASH-1": [] });
    const errors: string[] = [];
    const e = await engine(errors);
    const [first] = await e.dispatcher.pass();
    await rests(e, first?.run as Run, LIMIT);
    const { standard: _, ...tiers } = POOL.tiers ?? {};
    store.setGlobal({ ...POOL, tiers });
    expect(await e.dispatcher.pass()).toEqual([]);
    await e.dispatcher.pass();
    expect(errors).toEqual([
      expect.stringContaining(
        `DASH-1: the hand-off of its implement run ${first?.run.id} can't start: no account fits`,
      ),
    ]);
  });

  test("its node is gone from the config", async () => {
    await open({ "DASH-1": [] });
    const errors: string[] = [];
    const e = await engine(errors);
    const [first] = await e.dispatcher.pass();
    await rests(e, first?.run as Run, LIMIT);
    await store.updateRun(first?.run.id as string, (r) => ({ ...r, node: "gpu-box" }));
    expect(await e.dispatcher.pass()).toEqual([]);
    await e.dispatcher.pass();
    expect(errors).toEqual([
      `DASH-1: the hand-off of its implement run ${first?.run.id} can't start: its node gpu-box is no longer in the config`,
    ]);
  });
});

describe("when every account is out (§7.11)", () => {
  test("the hand-off waits with the earliest reset, before new tickets once an account is back", async () => {
    await open({ "DASH-1": [], "DASH-2": [] }, POOL, "max_agents = 1\n");
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    await rests(e, first?.run as Run, LIMIT);
    clock = new Date("2026-12-18T12:10:00Z");
    const [second] = await e.dispatcher.pass();
    expect(second?.run).toMatchObject({ ticket: "DASH-1", account: "personal" });
    clock = new Date("2026-12-18T12:30:00Z");
    // The personal account has no reset in its message: its shortest window, 5h.
    await rests(e, second?.run as Run, "Session limit reached ∙ /extra-usage to keep going");
    expect(store.accounts.marks(clock)).toEqual([
      { account: "company", until: "2026-12-18T15:00:00.000Z" },
      { account: "personal", until: "2026-12-18T17:30:00.000Z" },
    ]);

    // Nothing starts: the hand-off waits, and so does the ready ticket.
    expect(await e.dispatcher.pass()).toEqual([]);
    expect(store.ticket("dash", "DASH-2")?.status).toBe("refined");
    const items = inboxItems(store, clock);
    expect(items.map((i) => [i.kind, i.project, i.ticket, i.until])).toEqual([
      ["accounts_exhausted", null, null, "2026-12-18T15:00:00.000Z"],
    ]);
    expect(items[0]?.waiting).toEqual([
      {
        project: "dash",
        ticket: "DASH-1",
        title: "Ticket DASH-1",
        run_kind: "implement",
        run: second?.run.id as string,
        handoff: true,
        until: "2026-12-18T15:00:00.000Z",
        since: clock.toISOString(),
      },
      {
        project: "dash",
        ticket: "DASH-2",
        title: "Ticket DASH-2",
        run_kind: "implement",
        run: null,
        handoff: false,
        until: "2026-12-18T15:00:00.000Z",
        since: clock.toISOString(),
      },
    ]);

    // A restart is routed too: refused while no account fits, and nothing ends.
    const stopped = store.run(second?.run.id as string) as Run;
    const restart = restartRun(
      {
        store,
        runtime: e.runtime,
        topology,
        configDir,
        engineUrl: URL,
        now: () => clock,
        accountMarks: () => store.accounts.marks(clock),
      },
      stopped,
    );
    await expect(restart).rejects.toBeInstanceOf(RunActionError);
    await expect(restart).rejects.toMatchObject({
      code: "accounts_exhausted",
      details: { until: "2026-12-18T15:00:00.000Z" },
    });

    // The company account's reset passes: the hand-off starts first (max_agents = 1).
    clock = new Date("2026-12-18T15:00:01Z");
    const [third] = await e.dispatcher.pass();
    expect(third?.run).toMatchObject({
      ticket: "DASH-1",
      account: "company",
      handed_off_from: second?.run.id,
    });
    expect(store.ticket("dash", "DASH-2")?.status).toBe("refined");
    expect(inboxItems(store, clock).filter((i) => i.kind === "accounts_exhausted")).toEqual([]);
  });

  test("a hand-off that waits stays in the inbox while the agent limit is full too", async () => {
    await open({ "DASH-1": [] }, POOL, "max_agents = 1\n");
    const errors: string[] = [];
    const e = await engine(errors);
    const [first] = await e.dispatcher.pass();
    await rests(e, first?.run as Run, LIMIT);
    // Another run takes the freed slot on the personal account, which then runs out too.
    const plan = await e.dispatcher.plan(store.project("dash") as never, "Add a health page");
    expect(plan.run).toMatchObject({ account: "personal", state: "working" });
    await store.accounts.mark(
      {
        account: "personal",
        until: "2026-12-18T17:00:00.000Z",
        reason: "session",
        at: clock.toISOString(),
      },
      clock,
    );

    expect(await e.dispatcher.pass()).toEqual([]);
    expect(inboxItems(store, clock)).toMatchObject([
      {
        kind: "accounts_exhausted",
        until: "2026-12-18T15:00:00.000Z",
        waiting: [{ ticket: "DASH-1", run: first?.run.id as string, handoff: true }],
      },
    ]);
    expect(errors).toEqual([]);

    // The company account is back, but the slot isn't: held by the limit, not waiting.
    clock = new Date("2026-12-18T15:00:01Z");
    expect(await e.dispatcher.pass()).toEqual([]);
    expect(inboxItems(store, clock)).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("limit of 1 agent")]);
  });

  test("clearing a mark lets the hand-off start; cancelling drops it", async () => {
    const { personal: _, ...company } = POOL.accounts ?? {};
    await open(
      { "DASH-1": [] },
      GlobalConfigSchema.parse({ ...POOL, accounts: company, pool: { order: ["company"] } }),
    );
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    await rests(e, first?.run as Run, LIMIT);
    expect(await e.dispatcher.pass()).toEqual([]);
    expect(store.accounts.waiting().map((w) => w.run)).toEqual([first?.run.id as string]);

    // The ticket's runs say it waits, and until when (§13.3).
    expect(await listedRuns("DASH-1")).toMatchObject([
      { id: first?.run.id as string, handoff_wait: { until: "2026-12-18T15:00:00.000Z" } },
    ]);

    // Cancel run drops the waiting hand-off.
    const cancelled = await cancelRun(
      { store, runtime: e.runtime, now: () => clock },
      store.run(first?.run.id as string) as Run,
    );
    expect(cancelled.state).toBe("cancelled");
    expect(pendingHandoffs(store, store.project("dash") as never)).toEqual([]);
    await e.dispatcher.pass();
    expect(store.accounts.waiting()).toEqual([]);
    expect((await listedRuns("DASH-1"))[0]).not.toHaveProperty("handoff_wait");

    // Clearing the mark makes the account available again.
    expect(await store.accounts.clear("company", clock)).toBe(true);
    expect(store.accounts.marks(clock)).toEqual([]);
  });
});

describe("a hand-off the person drops while the dispatcher starts hand-offs (§7.11)", () => {
  const live = (e: Engine, ticket: string) =>
    e.runtime
      .allTerminals()
      .filter((t) => t.live && t.record.labels["board.ticket"] === ticket)
      .map((t) => t.record.labels["board.run"]);

  /** DASH-1's and DASH-2's runs hit the limit; `act` runs once, while DASH-1's hand-off starts. */
  async function whileFirstStarts(
    act: (e: Engine, second: Run) => Promise<unknown>,
  ): Promise<{ e: Engine; first: Run; second: Run; errors: string[] }> {
    await open({ "DASH-1": [], "DASH-2": [] });
    const errors: string[] = [];
    const e = await engine(errors);
    const [one, two] = await e.dispatcher.pass();
    const [first, second] = [one?.run as Run, two?.run as Run];
    await rests(e, first, LIMIT);
    await rests(e, second, LIMIT);
    expect(pendingHandoffs(store, store.project("dash") as never).map((r) => r.ticket)).toEqual([
      "DASH-1",
      "DASH-2",
    ]);
    let acted = false;
    e.runtime.onExec(async (...call) => {
      if (!acted) {
        acted = true;
        await act(e, store.run(second.id) as Run);
      }
      return answers(...call);
    });
    await e.dispatcher.pass();
    expect(acted).toBe(true);
    expect(store.run(first.id)?.handed_off_to).toBeDefined();
    expect(live(e, "DASH-1")).toEqual([store.run(first.id)?.handed_off_to as string]);
    return { e, first, second, errors };
  }

  const actions = (e: Engine) => ({ store, runtime: e.runtime, now: () => clock });

  test("cancel run: no agent starts for it", async () => {
    const { e, second, errors } = await whileFirstStarts((e, run) => cancelRun(actions(e), run));
    expect(store.run(second.id)?.state).toBe("cancelled");
    expect(store.runs().filter((r) => r.handed_off_from === second.id)).toEqual([]);
    expect(live(e, "DASH-2")).toEqual([]);
    await e.dispatcher.pass();
    expect(live(e, "DASH-2")).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("take over: no agent starts on the ticket", async () => {
    const { e, second, errors } = await whileFirstStarts((e, run) => takeOver(actions(e), run));
    expect(store.ticket("dash", "DASH-2")).toMatchObject({ status: "refined", agent: "never" });
    expect(store.runs().filter((r) => r.handed_off_from === second.id)).toEqual([]);
    expect(live(e, "DASH-2")).toEqual([]);
    await e.dispatcher.pass();
    expect(live(e, "DASH-2")).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("the ticket moved out of its active state: no agent starts on it", async () => {
    const { e, second } = await whileFirstStarts(() =>
      store.updateTicket("dash", "DASH-2", (t) => ({ ...t, status: "human_review" }), "human"),
    );
    expect(store.runs().filter((r) => r.handed_off_from === second.id)).toEqual([]);
    expect(live(e, "DASH-2")).toEqual([]);
  });

  /** Both accounts have an env folder under the node's home, read last before the launch. */
  const ENV_POOL = GlobalConfigSchema.parse({
    ...POOL,
    accounts: {
      ...POOL.accounts,
      personal: { ...POOL.accounts?.personal, env: { CLAUDE_CONFIG_DIR: "~/.claude-personal" } },
    },
  });

  /** A run of `kind` that hit the limit, its hand-off waiting. */
  async function limited(kind: Run["kind"]): Promise<{ e: Engine; old: Run }> {
    await open(
      kind === "plan" ? {} : { "DASH-1": kind === "review" ? ["status: agent_review"] : [] },
      ENV_POOL,
    );
    const e = await engine();
    const started =
      kind === "plan"
        ? await e.dispatcher.plan(store.project("dash") as never, "Add a health page")
        : (await e.dispatcher.pass())[0];
    const old = started?.run as Run;
    expect(old.kind).toBe(kind);
    await rests(e, old, LIMIT);
    return { e, old };
  }

  const expectDropped = (e: Engine, old: Run) => {
    expect(store.run(old.id)?.state).toBe("cancelled");
    const next = store.runs().filter((r) => r.handed_off_from === old.id);
    expect(next.map((r) => r.state)).toEqual(["cancelled"]);
    expect(next[0]?.error).toBe(undefined);
    expect(e.runtime.allTerminals().filter((t) => t.live)).toEqual([]);
    expect(inboxItems(store, clock)).toEqual([]);
  };

  test.each(["implement", "review", "plan"] as const)(
    "a %s run cancelled at any command of its own hand-off's start: nothing is launched",
    async (kind) => {
      for (let at = 0; ; at++) {
        const { e, old } = await limited(kind);
        const before = e.runtime.callsOf("start").length;
        let calls = 0;
        e.runtime.onExec(async (...call) => {
          // The old run's files go after the start, which is over by then.
          if (call[1][3] === REMOVE_FILES) return answers(...call);
          if (calls++ === at) await cancelRun(actions(e), store.run(old.id) as Run);
          return answers(...call);
        });
        await e.dispatcher.pass();
        // Past the last command: this start went through.
        if (calls <= at) {
          expect(at).toBeGreaterThan(3);
          expect(e.runtime.callsOf("start").length).toBe(before + 1);
          break;
        }
        expect(e.runtime.callsOf("start").length).toBe(before);
        expectDropped(e, old);
        await tracker?.stop();
        await store.close();
        await removeDir(dir);
        dir = await tempDir();
      }
    },
  );

  test("cancelled while its terminal is being started: the new agent is killed", async () => {
    const { e, old } = await limited("implement");
    const start = e.runtime.start.bind(e.runtime);
    e.runtime.start = async (...call) => {
      await cancelRun(actions(e), store.run(old.id) as Run);
      return start(...call);
    };
    const [result] = await e.dispatcher.pass();
    expect(result).toMatchObject({ started: false, run: { state: "cancelled" } });
    await e.runtime.settle();
    await e.tracker.idle();
    expectDropped(e, old);
  });
});

describe("hand-offs of review and planning runs (§7.11)", () => {
  test("a review run reviews the same commit on the next account, afresh", async () => {
    await open({ "DASH-1": ["status: agent_review"] });
    const e = await engine();
    const [review] = await e.dispatcher.pass();
    const old = review?.run as Run;
    expect(old).toMatchObject({ kind: "review", account: "company" });
    await rests(e, old, LIMIT);
    expect(store.run(old.id)?.state).toBe("stopped");
    const [next] = await e.dispatcher.pass();
    expect(next?.run).toMatchObject({
      kind: "review",
      ticket: "DASH-1",
      account: "personal",
      head: old.head,
      handed_off_from: old.id,
    });
    const task = e.runtime.callsOf("start").at(-1)?.argv.at(-1) ?? "";
    expect(task).toContain("Review the work afresh");
  });

  /** The pull request's fix request of DASH-1, made now (§8.5). */
  const addFix = () =>
    store.addFixRequest(
      "dash",
      "DASH-1",
      (number) => ({
        ticket: "DASH-1",
        number,
        reason: "conflict",
        pr: "https://github.com/example/dash/pull/1",
        head: "board/DASH-1@9e8d7b6",
        base: "main@3f2c1a0",
        checks: [],
        at: clock.toISOString(),
      }),
      "system",
    );
  const moveTo = (status: string) =>
    store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({ ...t, status, updated: clock.toISOString() }),
      "human",
    );
  const later = (minutes: number) => {
    clock = new Date(clock.getTime() + minutes * 60_000);
  };
  const pending = () => pendingHandoffs(store, store.project("dash") as never).map((r) => r.id);

  test("the hand-off of a fix run carries the fix request, the note and the ticket's sets (§7.12, §8.5)", async () => {
    await open(
      { "DASH-1": ["permissions:", "  - { set: registries, by: human }"] },
      GlobalConfigSchema.parse({
        ...POOL,
        permissions: { registries: { description: "Install", network: ["registry.npmjs.org"] } },
      }),
      '[permissions]\napproved = ["registries"]\n',
    );
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    await store.updateRun(first?.run.id as string, (r) => ({
      ...r,
      state: "submitted",
      submitted_at: clock.toISOString(),
      ended_at: clock.toISOString(),
    }));
    later(1);
    await addFix();
    later(1);
    const [rework] = await e.dispatcher.pass();
    const old = rework?.run as Run;
    expect(old).toMatchObject({ kind: "implement", account: "company", state: "working" });
    expect(old.permissions?.sets).toEqual(["default", "registries"]);

    await rests(e, old, LIMIT);
    const [next] = await e.dispatcher.pass();
    expect(next?.run).toMatchObject({ account: "personal", handed_off_from: old.id });
    expect(next?.run.permissions).toEqual(old.permissions as never);
    const task = e.runtime.callsOf("start").at(-1)?.argv.at(-1) ?? "";
    for (const text of [task, briefOf(e)]) {
      expect(text).toContain("## Hand-off");
      expect(text).toContain("## Fix requested by the pull request");
      expect(text).toContain("onto `origin/main`");
    }
  });

  test("a fix request after a dropped hand-off starts a rework run, not the hand-off", async () => {
    await open({ "DASH-1": [] });
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    const old = first?.run as Run;
    await rests(e, old, LIMIT);
    expect(pending()).toEqual([old.id]);
    // The person takes over; later the pull request asks for a fix.
    await moveTo("human_review");
    expect(pending()).toEqual([]);
    later(1);
    await addFix();
    await moveTo("in_progress");
    expect(pending()).toEqual([]);
    later(1);
    const [rework] = await e.dispatcher.pass();
    expect(rework?.run).toMatchObject({ kind: "implement", account: "personal" });
    expect(rework?.run.handed_off_from).toBe(undefined);
    const task = e.runtime.callsOf("start").at(-1)?.argv.at(-1) ?? "";
    expect(task).toContain("## Fix requested by the pull request");
    expect(task).not.toContain("## Hand-off");
  });

  /** Passes once, moving DASH-1 to `status` at the first command of the start. */
  async function passMoving(e: Engine, status: string): Promise<Run> {
    let moved = false;
    e.runtime.onExec(async (...call) => {
      if (!moved) {
        moved = true;
        await moveTo(status);
      }
      return answers(...call);
    });
    const [result] = await e.dispatcher.pass();
    expect(moved).toBe(true);
    expect(result?.run).toMatchObject({ state: "cancelled", dropped: true });
    return result?.run as Run;
  }

  test.each(["first", "rework"] as const)(
    "the hand-off of a %s run, dropped as its ticket moved, starts once the ticket is moved back",
    async (kind) => {
      const { e, old } = await limitedRun(kind);
      const dropped = await passMoving(e, "human_review");
      expect(dropped.handed_off_from).toBe(old.id);
      expect(pending()).toEqual([]);

      // Moved back, and away again during the next start too.
      later(1);
      await moveTo("in_progress");
      expect(pending()).toEqual([old.id]);
      expect((await listedRuns("DASH-1")).find((r) => r.id === old.id)?.handoff_wait).toBeDefined();
      await passMoving(e, "human_review");
      later(1);
      await moveTo("in_progress");

      const [next] = await e.dispatcher.pass();
      expect(next?.run).toMatchObject({ state: "working", handed_off_from: old.id });
      expect(next?.run.worktree).toBe(old.worktree);
      expect(store.run(old.id)?.handed_off_to).toBe(next?.run.id as string);
      expect(pending()).toEqual([]);
      expect(await e.dispatcher.pass()).toEqual([]);
    },
  );

  test("a rework run's restart dropped as its ticket moved: only its hand-off is due, also while it waits", async () => {
    const { e, old } = await limitedRun("rework");
    let moved = false;
    e.runtime.onExec(async (...call) => {
      if (!moved) {
        moved = true;
        await moveTo("human_review");
      }
      return answers(...call);
    });
    const restarted = await e.dispatcher.restart(store.run(old.id) as Run);
    expect(restarted.run).toMatchObject({ state: "cancelled", dropped: true });
    later(1);
    await moveTo("in_progress");
    expect(pending()).toEqual([old.id]);

    // The reset was misread as now: the hand-off still avoids the account that just ran out
    // for a while, but a rework run would start on it at once.
    const at = clock.toISOString();
    await store.updateRun(old.id, (r) => ({ ...r, limit: { ...r.limit, until: at } }) as Run);
    await store.accounts.clear("company", clock);
    const until = new Date(clock.getTime() + 3_600_000).toISOString();
    await store.accounts.mark({ account: "personal", reason: "session", until, at }, clock);
    expect(await e.dispatcher.pass()).toEqual([]);
    expect(store.accounts.waiting().map((w) => w.run)).toEqual([old.id]);

    later(20);
    const results = await e.dispatcher.pass();
    expect(results.map((r) => r.run.handed_off_from)).toEqual([old.id]);
  });

  /** DASH-1's first run, or the rework run after it, out of usage: its hand-off waits. */
  async function limitedRun(kind: "first" | "rework"): Promise<{ e: Engine; old: Run }> {
    await open({ "DASH-1": [] });
    const e = await engine();
    let [started] = await e.dispatcher.pass();
    if (kind === "rework") {
      await store.updateRun(started?.run.id as string, (r) => ({
        ...r,
        state: "submitted",
        submitted_at: clock.toISOString(),
        ended_at: clock.toISOString(),
      }));
      later(1);
      await addFix();
      later(1);
      [started] = await e.dispatcher.pass();
    }
    const old = started?.run as Run;
    await rests(e, old, LIMIT);
    later(1);
    expect(pending()).toEqual([old.id]);
    return { e, old };
  }

  const setAgent = (agent: "never" | "auto") =>
    store.updateTicket("dash", "DASH-1", (t) => ({ ...t, agent }), "human");
  const working = () => store.runs().filter((r) => r.state === "working" || r.state === "starting");

  /** How the person says that the stopped run's work shall not go on by itself. */
  const STOPS = {
    "a take over": (e: Engine, run: Run) =>
      takeOver({ store, runtime: e.runtime, now: () => clock }, store.run(run.id) as Run),
    "agent: never": () => setAgent("never"),
    "a cancel": (e: Engine, run: Run) =>
      cancelRun({ store, runtime: e.runtime, now: () => clock }, store.run(run.id) as Run),
  };
  const TABLE = (["first", "rework"] as const).flatMap((kind) =>
    (Object.keys(STOPS) as (keyof typeof STOPS)[]).flatMap((by) =>
      (["before its start", "during it", "after it was dropped"] as const).map(
        (when) => [by, when, kind] as const,
      ),
    ),
  );

  test.each(TABLE.filter(([by, when]) => by !== "a take over" || when !== "during it"))(
    "%s %s: the hand-off of a %s run doesn't start, also once the ticket is in progress",
    async (by, when, kind) => {
      const { e, old } = await limitedRun(kind);
      if (when === "during it") {
        let acted = false;
        e.runtime.onExec(async (...call) => {
          if (!acted) {
            acted = true;
            await STOPS[by](e, old);
          }
          return answers(...call);
        });
        const [result] = await e.dispatcher.pass();
        expect(acted).toBe(true);
        expect(result?.run).toMatchObject({
          state: "cancelled",
          dropped: true,
          handed_off_from: old.id,
        });
      } else {
        if (when === "after it was dropped") {
          await passMoving(e, "human_review");
          await moveTo("in_progress");
        }
        await STOPS[by](e, old);
      }
      later(1);
      await moveTo("in_progress");
      later(1);
      expect(pending()).toEqual([]);
      expect(await e.dispatcher.pass()).toEqual([]);
      expect(working()).toEqual([]);
      // Without a hand-off the stopped run is the person's, unless they cancelled it.
      expect(inboxItems(store, clock).map((i) => [i.kind, i.run])).toEqual(
        by === "a cancel" ? [] : [["agent_stopped", old.id]],
      );

      // Once agents may take the ticket again, the work goes on.
      await setAgent("auto");
      expect(pending()).toEqual(by === "a cancel" ? [] : [old.id]);
      const results = await e.dispatcher.pass();
      expect(results.map((r) => r.run.handed_off_from)).toEqual(by === "a cancel" ? [] : [old.id]);
    },
  );

  test.each(["first", "rework"] as const)(
    "a take over during the start of the hand-off of a %s run is refused; one of the new run isn't",
    async (kind) => {
      const { e, old } = await limitedRun(kind);
      const codes: string[] = [];
      e.runtime.onExec(async (...call) => {
        if (codes.length === 0) {
          const starting = working()[0] as Run;
          for (const run of [old, starting]) {
            await STOPS["a take over"](e, run).catch((error: RunActionError) => {
              codes.push(error.code);
            });
          }
        }
        return answers(...call);
      });
      const [next] = await e.dispatcher.pass();
      expect(codes).toEqual(["not_latest", "run_starting"]);
      expect(next?.run).toMatchObject({ state: "working", handed_off_from: old.id });
      await STOPS["a take over"](e, next?.run as Run);
      later(1);
      await moveTo("in_progress");
      expect(await e.dispatcher.pass()).toEqual([]);
      expect(working()).toEqual([]);
    },
  );

  test("cancelled by the person after such a drop, it doesn't start when the ticket is moved back", async () => {
    await open({ "DASH-1": [] });
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    await rests(e, first?.run as Run, LIMIT);
    later(1);
    await passMoving(e, "human_review");
    await moveTo("in_progress");
    // The Runs tab and the engine act on the stopped run, not on the dropped one.
    expect(latestImplementationRun(await listedRuns("DASH-1"))?.id).toBe(first?.run.id as string);
    await cancelRun(
      { store, runtime: e.runtime, now: () => clock },
      store.run(first?.run.id as string) as Run,
    );
    expect(pending()).toEqual([]);
    expect(await e.dispatcher.pass()).toEqual([]);
  });

  test("a fix request made after such a drop starts a rework run, not the hand-off", async () => {
    await open({ "DASH-1": [] });
    const e = await engine();
    const [first] = await e.dispatcher.pass();
    await rests(e, first?.run as Run, LIMIT);
    later(1);
    await passMoving(e, "human_review");
    later(1);
    await addFix();
    await moveTo("in_progress");
    expect(pending()).toEqual([]);
    later(1);
    const [rework] = await e.dispatcher.pass();
    expect(rework?.run).toMatchObject({ kind: "implement", state: "working" });
    expect(rework?.run.handed_off_from).toBe(undefined);
  });

  test("a ticket back in review is reviewed anew, not by an old review's hand-off", async () => {
    await open({ "DASH-1": ["status: agent_review"] });
    const e = await engine();
    const [review] = await e.dispatcher.pass();
    const old = review?.run as Run;
    await rests(e, old, LIMIT);
    expect(pending()).toEqual([old.id]);
    later(1);
    await moveTo("human_review");
    later(1);
    await moveTo("agent_review");
    expect(pending()).toEqual([]);
    later(1);
    const [next] = await e.dispatcher.pass();
    expect(next?.run).toMatchObject({ kind: "review", ticket: "DASH-1", account: "personal" });
    expect(next?.run.handed_off_from).toBe(undefined);
  });

  test("a planning run plans the same request on the next account", async () => {
    await open({});
    const e = await engine();
    const plan = await e.dispatcher.plan(store.project("dash") as never, "Add a health page");
    const old = plan.run;
    expect(old).toMatchObject({ kind: "plan", account: "company", tier: "strong" });
    await rests(e, old, LIMIT);
    const [next] = await e.dispatcher.pass();
    expect(next?.run).toMatchObject({
      kind: "plan",
      profile: PLANNER_PROFILE,
      prompt: "Add a health page",
      account: "personal",
      node: old.node,
      handed_off_from: old.id,
    });
  });
});

describe("a hand-off is started once (§7.11)", () => {
  test("a planning run written before the engine stopped, without the link back, isn't planned again", async () => {
    await open({});
    const e = await engine();
    const plan = await e.dispatcher.plan(store.project("dash") as never, "Add a health page");
    await rests(e, plan.run, LIMIT);
    const [next] = await e.dispatcher.pass();
    expect(next?.run.handed_off_from).toBe(plan.run.id);
    // As a crash between writing the new run and linking the old one leaves it.
    await store.updateRun(plan.run.id, ({ handed_off_to: _, ...run }) => run as Run);
    expect(store.run(plan.run.id)?.handed_off_to).toBe(undefined);
    expect(pendingHandoffs(store, store.project("dash") as never)).toEqual([]);
    expect(await e.dispatcher.pass()).toEqual([]);
  });
});

describe("runtime/accounts.json (§5.1, §7.11)", () => {
  test("a shorter mark never replaces a longer one on the same account", async () => {
    await open({});
    const mark = (until: string, reason: "weekly" | "rate", now = NOW) =>
      store.accounts.mark({ account: "company", until, reason, at: now.toISOString() }, now);
    await mark("2026-12-25T09:00:00.000Z", "weekly");
    await mark("2026-12-18T12:15:00.000Z", "rate");
    expect(store.accounts.records(NOW)).toMatchObject([
      { until: "2026-12-25T09:00:00.000Z", reason: "weekly" },
    ]);
    // A longer one does, and so does any once the first has passed.
    await mark("2026-12-26T09:00:00.000Z", "weekly");
    expect(store.accounts.marks(NOW)).toHaveLength(1);
    const later = new Date("2026-12-27T09:00:00Z");
    await mark("2026-12-27T09:15:00.000Z", "rate", later);
    expect(store.accounts.marks(later)).toEqual([
      { account: "company", until: "2026-12-27T09:15:00.000Z" },
    ]);
  });

  test("marks survive a restart of the engine; one whose time passed is dropped", async () => {
    await open({});
    await store.accounts.mark(
      {
        account: "company",
        until: "2026-12-18T15:00:00.000Z",
        reason: "session",
        run: "r_1",
        at: NOW.toISOString(),
      },
      NOW,
    );
    await store.close();
    store = await Store.open({ dataDir: dir, global: POOL, watch: false });
    expect(store.accounts.marks(NOW)).toEqual([
      { account: "company", until: "2026-12-18T15:00:00.000Z" },
    ]);
    expect(store.accounts.marks(new Date("2026-12-18T15:00:00Z"))).toEqual([]);
  });

  test("an invalid file is reported, never written, and read as holding no marks", async () => {
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(join(dir, "runtime/accounts.json"), "{ broken");
    await open({});
    expect(store.problems().map((p) => p.path)).toContain("runtime/accounts.json");
    await store.accounts.mark(
      {
        account: "company",
        until: "2026-12-18T15:00:00.000Z",
        reason: "session",
        at: NOW.toISOString(),
      },
      NOW,
    );
    // Kept in memory and used by the router as any mark.
    expect(store.accounts.marks(NOW)).toHaveLength(1);
    expect(await readFile(join(dir, "runtime/accounts.json"), "utf8")).toBe("{ broken");
  });
});
