/**
 * A ticket the person moves while its run is starting (§7.6, §8.2): whatever
 * step the start is at, no agent works on it afterwards.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Run } from "@herdr-board/core";
import { type ExecHandler, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import { cancelRun } from "./actions.ts";
import { Dispatcher } from "./dispatcher.ts";
import { planReview, startReviewRun } from "./review.ts";
import { submitRun } from "./submit.ts";

const START = "2026-12-01T12:00:00Z";
const URL = "http://127.0.0.1:7317";
const GLOBAL: GlobalConfig = {
  default_node: "gpu-box",
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
};
const topology = Topology.fromConfig(GLOBAL);

let dir: string;
let configDir: string;
let store: Store;
let clock: Date;

beforeEach(async () => {
  dir = await tempDir();
  configDir = await tempDir();
  clock = new Date(START);
});
afterEach(async () => {
  await close();
  await removeDir(configDir);
});

async function close(): Promise<void> {
  await store?.close();
  await removeDir(dir);
}

async function open(status: string, watch = false): Promise<void> {
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\nbase_branch = "main"\n',
  );
  await writeFile(
    join(dir, "projects/dash/tickets/DASH-1.md"),
    `---\nkey: DASH-1\ntype: task\ntitle: Ticket\nstatus: ${status}\ncreated: 2026-11-30T10:00:00Z\nupdated: 2026-11-30T10:00:00Z\n---\nDo it.\n`,
  );
  store = await Store.open({ dataDir: dir, global: GLOBAL, watch, watchDebounce: 10 });
}

/** DASH-1's earlier implementation run, over by the time the test starts. */
function implemented(state: "submitted" | "stopped"): Promise<Run> {
  return store.writeRun({
    id: "r_impl",
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t90",
    worktree: "/home/dev/wt/DASH-1",
    branch: "board/DASH-1",
    state,
    ...(state === "submitted" ? { submitted_at: "2026-12-01T11:00:00Z" } : {}),
    started_at: "2026-12-01T10:00:00Z",
    ended_at: "2026-12-01T11:01:00Z",
  });
}

/** What the checkouts, the submission and the start ask of the node. */
const answers: ExecHandler = (_node, argv) => {
  const line = argv.join(" ");
  if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
  if (/\^\{commit\}|rev-parse refs\/heads/.test(line)) return { stdout: "9e8d7b6\n" };
  if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
  if (line.includes("rev-list --count")) return { stdout: "2\n" };
  return {};
};

interface Engine {
  runtime: FakeRuntime;
  dispatcher: Dispatcher;
  nodes: NodesService;
}

function engine(): Engine {
  const runtime = new FakeRuntime({ topology }).onExec(answers);
  const nodes = new NodesService(topology, runtime, { now: () => clock });
  const dispatcher = new Dispatcher({
    store,
    runtime,
    nodes,
    configDir,
    engineUrl: URL,
    now: () => clock,
    onError: () => {},
    delivery: { timeoutMs: 200 },
  });
  return { runtime, dispatcher, nodes };
}

const move = (status: string) =>
  store.updateTicket(
    "dash",
    "DASH-1",
    (t) => ({ ...t, status, updated: clock.toISOString() }),
    "human",
  );

const live = (e: Engine) => e.runtime.allTerminals().filter((t) => t.live);
const newRuns = () => store.runs().filter((r) => r.id !== "r_impl");

/** Each kind of start: the data it needs, and what begins it. */
const STARTS = {
  "new ticket": {
    prepare: () => open("refined"),
    begin: (e: Engine) => e.dispatcher.pass(),
  },
  rework: {
    prepare: async () => {
      await open("in_progress");
      await implemented("submitted");
      await store.addReview(
        "dash",
        "DASH-1",
        (round) => ({
          ticket: "DASH-1",
          round,
          run: "r_rev",
          profile: "reviewer",
          base: "main@3f2c1a0",
          head: "board/DASH-1@9e8d7b6",
          verdict: "reject",
          risk: "med",
          criteria: [],
          findings: [{ severity: "major", file: "src/a.ts", line: 3, title: "Off by one" }],
          submitted: "2026-12-01T11:30:00Z",
        }),
        "agent:r_rev",
      );
    },
    begin: (e: Engine) => e.dispatcher.pass(),
  },
  restart: {
    prepare: async () => {
      await open("in_progress");
      await implemented("stopped");
    },
    begin: (e: Engine) => e.dispatcher.restart(store.run("r_impl") as Run),
  },
  review: {
    prepare: async () => {
      await open("agent_review");
      await implemented("submitted");
    },
    begin: (e: Engine) => e.dispatcher.pass(),
  },
} as const;

describe.each(Object.keys(STARTS) as (keyof typeof STARTS)[])("a %s run", (kind) => {
  const { prepare, begin } = STARTS[kind];

  /** The person moved the ticket on during the start: it stays there, and nobody works on it. */
  function expectDropped(e: Engine): void {
    expect(store.ticket("dash", "DASH-1")?.status).toBe("cancelled");
    expect(live(e)).toEqual([]);
    expect(newRuns()).toHaveLength(1);
    expect(newRuns()[0]).toMatchObject({ state: "cancelled", ended_at: clock.toISOString() });
    expect(newRuns()[0]?.error).toBeUndefined();
    expect(inboxItems(store, clock)).toEqual([]);
  }

  test("whose ticket is moved at any command of its start is cancelled, and nothing is launched", async () => {
    for (let at = 0; ; at++) {
      await prepare();
      const e = engine();
      // The node's readiness check comes before anything is planned.
      await e.nodes.check();
      let calls = 0;
      e.runtime.onExec(async (...call) => {
        if (calls++ === at) await move("cancelled");
        return answers(...call);
      });
      await begin(e);
      // Past the last command: this start went through.
      if (calls <= at) {
        expect(at).toBeGreaterThan(3);
        expect(live(e)).toHaveLength(1);
        expect(newRuns().map((r) => r.state)).toEqual(["working"]);
        return;
      }
      expect(e.runtime.callsOf("start")).toEqual([]);
      expectDropped(e);
      await close();
      dir = await tempDir();
    }
  });

  test("whose ticket is moved while its terminal is being started is cancelled, and its agent killed", async () => {
    await prepare();
    const e = engine();
    const start = e.runtime.start.bind(e.runtime);
    e.runtime.start = async (...call) => {
      const terminal = await start(...call);
      await move("cancelled");
      return terminal;
    };
    await begin(e);
    expect(e.runtime.callsOf("start")).toHaveLength(1);
    expectDropped(e);
  });
});

test("a rejected ticket moved away during its rework run's start gets one when it is moved back", async () => {
  await STARTS.rework.prepare();
  const e = engine();
  await e.nodes.check();
  let moved = false;
  e.runtime.onExec(async (...call) => {
    if (!moved) {
      moved = true;
      await move("todo");
    }
    return answers(...call);
  });
  await e.dispatcher.pass();
  expect(newRuns().map((r) => [r.state, r.dropped])).toEqual([["cancelled", true]]);

  clock = new Date(clock.getTime() + 60_000);
  await move("in_progress");
  await e.dispatcher.pass();
  await e.dispatcher.pass();
  expect(newRuns().map((r) => r.state)).toEqual(["cancelled", "working"]);
  expect(live(e)).toHaveLength(1);
});

/** A rejected ticket whose stopped rework run `r_rework` was restarted, and dropped as it moved. */
async function droppedRestart(): Promise<ReturnType<typeof engine>> {
  await STARTS.rework.prepare();
  // The round's rework run stopped: it isn't started again by itself.
  await store.writeRun({
    ...(store.run("r_impl") as Run),
    id: "r_rework",
    state: "stopped",
    submitted_at: undefined,
    started_at: "2026-12-01T11:40:00Z",
    ended_at: "2026-12-01T11:50:00Z",
  });
  const e = engine();
  await e.nodes.check();
  await e.dispatcher.pass();
  expect(since()).toEqual([]);

  let moved = false;
  e.runtime.onExec(async (...call) => {
    if (!moved) {
      moved = true;
      await move("todo");
    }
    return answers(...call);
  });
  await e.dispatcher.restart(store.run("r_rework") as Run);
  expect(since().map((r) => [r.state, r.dropped])).toEqual([["cancelled", true]]);
  clock = new Date(clock.getTime() + 60_000);
  return e;
}
const since = () => newRuns().filter((r) => r.id !== "r_rework");

test("a rejected ticket moved away while its stopped rework run is restarted gets one when it is moved back", async () => {
  const e = await droppedRestart();
  await move("in_progress");
  await e.dispatcher.pass();
  await e.dispatcher.pass();
  expect(since().map((r) => r.state)).toEqual(["cancelled", "working"]);
  expect(live(e)).toHaveLength(1);
});

test.each(["before it is moved back", "during the next run's start"] as const)(
  "a stopped rework run cancelled after its restart was dropped, %s: no other starts by itself",
  async (when) => {
    const e = await droppedRestart();
    const cancel = () =>
      cancelRun({ store, runtime: e.runtime, now: () => clock }, store.run("r_rework") as Run);
    if (when === "before it is moved back") await cancel();
    await move("in_progress");
    let acted = when === "before it is moved back";
    e.runtime.onExec(async (...call) => {
      if (!acted) {
        acted = true;
        await cancel();
      }
      return answers(...call);
    });
    await e.dispatcher.pass();
    await e.dispatcher.pass();
    expect(store.run("r_rework")?.state).toBe("cancelled");
    expect(since().every((r) => r.dropped)).toBe(true);
    expect(since()).toHaveLength(when === "before it is moved back" ? 1 : 2);
    expect(live(e)).toEqual([]);
  },
);

test("a ticket moved away while its first run is restarted offers the stopped run again when it is moved back", async () => {
  await STARTS.restart.prepare();
  const e = engine();
  await e.nodes.check();
  const stopped = [["agent_stopped", "r_impl"]];
  const items = () => inboxItems(store, clock).map((i) => [i.kind, i.run]);
  expect(items()).toEqual(stopped);
  let moved = false;
  e.runtime.onExec(async (...call) => {
    if (!moved) {
      moved = true;
      await move("todo");
    }
    return answers(...call);
  });
  await e.dispatcher.restart(store.run("r_impl") as Run);
  expect(newRuns().map((r) => [r.state, r.dropped])).toEqual([["cancelled", true]]);
  expect(items()).toEqual([]);
  await move("in_progress");
  expect(items()).toEqual(stopped);
  expect(await e.dispatcher.restart(store.run("r_impl") as Run)).toMatchObject({ started: true });
});

test("a run under way whose restart is dropped as its ticket moved can be restarted once it is moved back", async () => {
  await open("refined");
  const e = engine();
  const [first] = await e.dispatcher.pass();
  const run = first?.run as Run;
  expect(run.state).toBe("working");
  let moved = false;
  e.runtime.onExec(async (...call) => {
    if (!moved) {
      moved = true;
      await move("todo");
    }
    return answers(...call);
  });
  clock = new Date(clock.getTime() + 60_000);
  const restarted = await e.dispatcher.restart(run);
  expect(restarted.run).toMatchObject({ state: "cancelled", dropped: true });
  expect(store.run(run.id)?.state).toBe("stopped");
  expect(live(e)).toEqual([]);
  await move("in_progress");
  expect(inboxItems(store, clock).map((i) => [i.kind, i.run])).toEqual([["agent_stopped", run.id]]);
  expect(await e.dispatcher.restart(store.run(run.id) as Run)).toMatchObject({ started: true });
  expect(live(e)).toHaveLength(1);
});

test("a rework run is dropped when its ticket is set to agent: never during its start", async () => {
  await STARTS.rework.prepare();
  const e = engine();
  await e.nodes.check();
  const agent = (value: "never" | "auto") =>
    store.updateTicket("dash", "DASH-1", (t) => ({ ...t, agent: value }), "human");
  let set = false;
  e.runtime.onExec(async (...call) => {
    if (!set) {
      set = true;
      await agent("never");
    }
    return answers(...call);
  });
  await e.dispatcher.pass();
  expect(newRuns().map((r) => [r.state, r.dropped])).toEqual([["cancelled", true]]);
  expect(await e.dispatcher.pass()).toEqual([]);
  expect(live(e)).toEqual([]);
  clock = new Date(clock.getTime() + 60_000);
  await agent("auto");
  await e.dispatcher.pass();
  expect(live(e)).toHaveLength(1);
});

describe("a ticket file changed by hand during the start", () => {
  const path = () => join(dir, "projects/dash/tickets/DASH-1.md");

  /** Starts DASH-1's run; at its first command `act` changes the file, which the engine then reads. */
  async function startWhile(act: () => Promise<void>, read: () => boolean): Promise<Engine> {
    await open("refined", true);
    const e = engine();
    await e.nodes.check();
    let acted = false;
    e.runtime.onExec(async (...call) => {
      if (!acted) {
        acted = true;
        await act();
        const until = Date.now() + 3_000;
        while (!read() && Date.now() < until) await Bun.sleep(5);
        expect(read()).toBe(true);
      }
      return answers(...call);
    });
    await e.dispatcher.pass();
    return e;
  }

  test("deleted: the run is cancelled", async () => {
    const e = await startWhile(
      () => rm(path()),
      () => store.ticket("dash", "DASH-1") === undefined,
    );
    expect(newRuns().map((r) => r.state)).toEqual(["cancelled"]);
    expect(live(e)).toEqual([]);
  });

  test("invalid for the moment: the run goes on", async () => {
    const e = await startWhile(
      () => writeFile(path(), "---\nkey: DASH-1\nstatus:\n---\n"),
      () => store.problems().some((p) => p.path.endsWith("DASH-1.md")),
    );
    expect(newRuns().map((r) => r.state)).toEqual(["working"]);
    expect(live(e)).toHaveLength(1);
  });
});

test("an agent that submits before its start is recorded isn't taken for a moved ticket", async () => {
  await open("refined");
  const e = engine();
  const start = e.runtime.start.bind(e.runtime);
  e.runtime.start = async (...call) => {
    const terminal = await start(...call);
    const [run] = newRuns();
    await submitRun(store, e.runtime, run as Run, "DASH-1", "Done", clock);
    return terminal;
  };
  const [first] = await e.dispatcher.pass();
  expect(first).toMatchObject({ started: true, run: { kind: "implement", state: "working" } });
  expect(store.run(first?.run.id as string)?.submitted_at).toBeDefined();
});

describe("a review run (§8.2)", () => {
  test("whose ticket left review after it was planned starts nothing", async () => {
    await STARTS.review.prepare();
    const e = engine();
    const project = store.project("dash") as never;
    const reachability = await e.nodes.check();
    const candidate = planReview(store, project, { topology, reachability });
    if (!candidate) throw new Error("nothing planned");
    await move("human_review");
    const before = e.runtime.callsOf("exec").length;
    const result = await startReviewRun(
      { store, runtime: e.runtime, topology, configDir, engineUrl: URL, now: () => clock },
      project,
      candidate,
    );
    expect(result).toMatchObject({ started: false, run: { state: "cancelled" } });
    expect((result as { reason: string }).reason).toBe(
      "DASH-1 was moved to human_review meanwhile",
    );
    // Not one command ran on the node.
    expect(e.runtime.callsOf("exec")).toHaveLength(before);
    expect(e.runtime.callsOf("start")).toEqual([]);
  });

  test("whose ticket went back and came to review again meanwhile gives way to the new entry's", async () => {
    await STARTS.review.prepare();
    const e = engine();
    await e.nodes.check();
    let moved = false;
    e.runtime.onExec(async (...call) => {
      if (!moved) {
        moved = true;
        clock = new Date(clock.getTime() + 60_000);
        await move("in_progress");
        clock = new Date(clock.getTime() + 60_000);
        await move("agent_review");
      }
      return answers(...call);
    });
    await e.dispatcher.pass();
    expect(newRuns().map((r) => [r.kind, r.state])).toEqual([
      ["review", "cancelled"],
      ["review", "working"],
    ]);
    expect(live(e)).toHaveLength(1);
  });
});
