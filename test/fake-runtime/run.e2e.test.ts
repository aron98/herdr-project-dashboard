/**
 * End to end: one run of an agent, from a refined ticket to Agent review
 * (§7.6, §7.8), with the engine's store, API and node checks on a temporary
 * data folder and the fake runtime in place of herdr-core.
 *
 * The run tracker is a later issue of M5 (the dispatcher is exercised in
 * `dispatch.e2e.test.ts`); until it exists, {@link RunDriver} below does the
 * part of both with the same runtime calls the spec describes, so the fake
 * runtime is exercised the way they will use it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Board, Card } from "../../packages/core/index.ts";
import {
  canTransition,
  DEFAULT_WORKFLOW,
  type Run,
  RunSchema,
  type RunState,
  type Ticket,
} from "../../packages/core/index.ts";
import { DEFAULT_FEED_OPTIONS } from "../../packages/engine/api/events.ts";
import { apiRouter, createHandler } from "../../packages/engine/api/server.ts";
import { followedRuns } from "../../packages/engine/dispatch/placement.ts";
import {
  type NodesResponse,
  NodesService,
  READINESS_CHECK,
  RUN_LABEL,
} from "../../packages/engine/nodes/service.ts";
import { Topology } from "../../packages/engine/nodes/topology.ts";
import type { EventStream, RuntimeEvent } from "../../packages/engine/runtime/types.ts";
import { Store } from "../../packages/engine/store/store.ts";
import { removeDir, tempDir } from "../../packages/engine/store/test-support.test-helpers.ts";
import type { InboxEntry } from "../../packages/engine/views/inbox.ts";
import { FakeRuntime, type FakeTerminal } from "./runtime.ts";

const TOKEN = "test-token-0123456789";
const NOW = new Date("2026-12-01T12:00:00Z");
const topology = Topology.fromConfig({
  nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
});

const TICKET = `---
key: DASH-1
type: task
title: Add a health check
status: refined
created: 2026-11-30T10:00:00Z
updated: 2026-11-30T10:00:00Z
---
## Description

Add \`GET /health\`.

## Acceptance criteria

- [ ] It answers 200
`;

let dir: string;
let store: Store;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n',
  );
  await writeFile(join(dir, "projects/dash/tickets/DASH-1.md"), TICKET);
  store = await Store.open({ dataDir: dir });
});
afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

/**
 * Stands in for the dispatcher (§7.6) and the run tracker (§7.8): starts one
 * implementation run and maps its terminal's events onto the run.
 */
class RunDriver {
  run: Run | undefined;
  private submitted = false;
  private saving = Promise.resolve();
  private stream: EventStream | undefined;

  constructor(
    private readonly runtime: FakeRuntime,
    private readonly node: string,
  ) {}

  async follow(): Promise<void> {
    this.stream = this.runtime.events({ labels: { "board.project": "dash" } }, (event) =>
      this.onEvent(event),
    );
    await this.stream.ready;
  }

  stop(): void {
    this.stream?.close();
  }

  async start(key: string, argv: string[]): Promise<void> {
    await this.transition(key, "in_progress");
    const worktree = `/home/dev/.local/share/herdr-board/worktrees/dash/${key}`;
    this.run = {
      id: "r_1",
      kind: "implement",
      project: "dash",
      ticket: key,
      profile: "implementer",
      node: this.node,
      terminal: null,
      worktree,
      branch: `board/${key}`,
      state: "starting",
      started_at: NOW.toISOString(),
      ended_at: null,
    };
    await this.save();
    const checkout = await this.runtime.exec(this.node, [
      "git",
      "-C",
      "/home/dev/.local/share/herdr-board/repos/dash",
      "worktree",
      "add",
      "-b",
      `board/${key}`,
      worktree,
    ]);
    expect(checkout.code).toBe(0);
    const terminal = await this.runtime.start(this.node, [...argv, "Read .board/ticket.md"], {
      cwd: worktree,
      labels: {
        [RUN_LABEL]: this.run.id,
        "board.ticket": key,
        "board.project": "dash",
        "herdr.space": "board-dash",
        "herdr.tab": key,
      },
      env: {
        BOARD_URL: "http://127.0.0.1:7317",
        BOARD_TOKEN: "run-token",
        BOARD_TICKET: key,
        BOARD_RUN: this.run.id,
      },
    });
    await this.update({ terminal: terminal.address, state: "working" });
  }

  /** `board submit` from the agent (actor `agent`, §6.2). */
  async submit(key: string, summary: string): Promise<void> {
    this.submitted = true;
    await this.transition(key, "agent_review", { commits: 1 });
    await this.update({ summary });
  }

  private onEvent(event: RuntimeEvent): void {
    const run = this.run;
    if (!run || event.type === "snapshot" || event.terminal !== run.terminal) return;
    if (event.type === "status") {
      const state = event.status?.state;
      if (state === "working") void this.update({ state: "working" });
      else if (state === "blocked") void this.update({ state: "blocked" });
      else if ((state === "idle" || state === "done") && this.submitted) {
        void this.update({ state: "submitted", ended_at: NOW.toISOString() });
      }
    }
    if (event.type === "finished" && !this.submitted) {
      void this.update({ state: "failed", ended_at: NOW.toISOString() });
    }
  }

  private async transition(
    key: string,
    to: string,
    submission?: { commits: number },
  ): Promise<void> {
    const ticket = store.ticket("dash", key) as Ticket;
    const check = canTransition(
      ticket,
      to,
      { type: "agent", ticket: key },
      {
        workflow: DEFAULT_WORKFLOW,
        now: NOW,
        statusOf: (k) => store.ticket("dash", k)?.status,
        capacity: true,
        submission,
        maxRounds: 3,
        humanReview: "always",
      },
    );
    expect(check).toMatchObject({ allowed: true });
    await store.writeTicket(
      "dash",
      { ...ticket, status: to, updated: NOW.toISOString() },
      `agent:${this.run?.id ?? "r_1"}`,
    );
  }

  /** Resolves once every change to the run is written. */
  saved(): Promise<void> {
    return this.saving;
  }

  private update(change: Partial<Run> & { state?: RunState }): Promise<void> {
    if (!this.run || FINISHED.includes(this.run.state)) return this.saving;
    this.run = { ...this.run, ...change };
    return this.save();
  }

  /** Appends the run as it is now to `runtime/runs.jsonl`, in order. */
  private save(): Promise<void> {
    const run = RunSchema.parse(this.run);
    this.saving = this.saving.then(async () => {
      await mkdir(join(dir, "runtime"), { recursive: true });
      await appendFile(join(dir, "runtime/runs.jsonl"), `${JSON.stringify(run)}\n`);
    });
    return this.saving;
  }
}

const FINISHED: readonly RunState[] = ["submitted", "failed", "stopped", "cancelled"];

/** The engine's API over the data folder as it is now (runs are read at start-up). */
async function api(runtime: FakeRuntime, driver: RunDriver) {
  await driver.saved();
  await store.close();
  store = await Store.open({ dataDir: dir });
  const handle = createHandler(
    apiRouter({
      store,
      startedAt: NOW,
      feed: DEFAULT_FEED_OPTIONS,
      nodes: new NodesService(topology, runtime, { runs: () => followedRuns(store, topology) }),
      now: () => NOW,
    }),
    TOKEN,
  );
  return async <T>(path: string): Promise<T> => {
    const response = await handle(
      new Request(`http://127.0.0.1${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as T;
  };
}

function card(board: Board, key: string): Card | undefined {
  for (const lane of board.lanes) {
    for (const cards of Object.values(lane.cells)) {
      const found = cards.find((c) => c.key === key);
      if (found) return found;
    }
  }
  return undefined;
}

function gpuBox(nodes: NodesResponse) {
  return nodes.nodes.find((n) => n.node === "gpu-box");
}

test("a run takes a ticket from Refined to Agent review, through a question", async () => {
  const runtime = new FakeRuntime({ topology });
  const driver = new RunDriver(runtime, "gpu-box");
  let answer: (text: string) => void = () => {};
  runtime.program("fake-agent", {
    start(agent: FakeTerminal) {
      agent.print(`task: ${agent.info.argv.at(-1)}`).status("working", { app: "fake-agent" });
      agent.status("blocked", { app: "fake-agent", kind: "question", msg: "Use port 8080?" });
    },
    async send(agent, text) {
      answer(text);
      agent.status("working", { app: "fake-agent" });
      await driver.submit(agent.env.BOARD_TICKET as string, "Added GET /health");
      agent.status("idle", { app: "fake-agent" });
    },
  });
  const answered = new Promise<string>((resolve) => {
    answer = resolve;
  });

  await driver.follow();
  await driver.start("DASH-1", ["fake-agent", "--model", "x"]);
  await runtime.settle();

  // The agent asked a question: the run is blocked, and so is the card.
  expect(driver.run?.state).toBe("blocked");
  let get = await api(runtime, driver);
  expect(card(await get<Board>("/v1/projects/dash/board"), "DASH-1")).toMatchObject({
    status: "in_progress",
    state: "blocked",
    run: "r_1",
  });
  expect(
    (await get<{ items: InboxEntry[] }>("/v1/inbox")).items.map((i) => [i.kind, i.ticket]),
  ).toContainEqual(["agent_blocked", "DASH-1"]);
  expect(gpuBox(await get<NodesResponse>("/v1/nodes"))?.running_agents).toBe(1);

  // The person answers through the runtime; the agent works on and submits.
  const address = driver.run?.terminal as string;
  expect(address).toBe("gpu-box/t1");
  expect((await runtime.read(address)).text).toBe("task: Read .board/ticket.md");
  await runtime.send(address, "yes", { force: true });
  expect(await answered).toBe("yes");
  await runtime.settle();
  driver.stop();

  expect(driver.run).toMatchObject({
    state: "submitted",
    summary: "Added GET /health",
    ended_at: NOW.toISOString(),
  });
  get = await api(runtime, driver);
  expect(store.ticket("dash", "DASH-1")?.status).toBe("agent_review");
  expect(card(await get<Board>("/v1/projects/dash/board"), "DASH-1")).toMatchObject({
    status: "agent_review",
    state: "review",
    run: null,
  });
  expect((await get<{ items: InboxEntry[] }>("/v1/inbox")).items).toEqual([]);
  expect(runtime.terminal(address).info).toMatchObject({ state: "live", turn: 2 });

  // The run's calls, in the order of §7.6 (`GET /v1/nodes` adds `machines`,
  // `list` and the readiness check's `exec`).
  const ofRun = runtime.calls.filter(
    (c) =>
      c.op !== "machines" && c.op !== "list" && !(c.op === "exec" && c.argv[3] === READINESS_CHECK),
  );
  expect(ofRun.map((c) => c.op)).toEqual(["events", "exec", "start", "read", "send"]);
  expect(runtime.callsOf("events")[0]?.filter.labels).toEqual({ "board.project": "dash" });
  const start = runtime.callsOf("start")[0];
  expect(start?.options.labels).toEqual({
    "board.run": "r_1",
    "board.ticket": "DASH-1",
    "board.project": "dash",
    "herdr.space": "board-dash",
    "herdr.tab": "DASH-1",
  });
  expect(Object.keys(start?.options.env ?? {}).sort()).toEqual([
    "BOARD_RUN",
    "BOARD_TICKET",
    "BOARD_TOKEN",
    "BOARD_URL",
  ]);
});

test("an agent that exits without submitting fails its run and leaves the ticket in progress", async () => {
  const runtime = new FakeRuntime({ topology });
  runtime.program("fake-agent", {
    start(agent) {
      agent.status("working").status("idle").exit(1);
    },
  });
  const driver = new RunDriver(runtime, "gpu-box");
  await driver.follow();
  await driver.start("DASH-1", ["fake-agent"]);
  await runtime.settle();
  driver.stop();

  expect(driver.run).toMatchObject({ state: "failed", ended_at: NOW.toISOString() });
  const get = await api(runtime, driver);
  expect(store.ticket("dash", "DASH-1")?.status).toBe("in_progress");
  expect(
    (await get<{ items: InboxEntry[] }>("/v1/inbox")).items.map((i) => [i.kind, i.ticket]),
  ).toContainEqual(["agent_stopped", "DASH-1"]);
  expect(gpuBox(await get<NodesResponse>("/v1/nodes"))?.running_agents).toBe(0);
  expect(runtime.terminal("gpu-box/t1").info).toMatchObject({
    state: "finished",
    exitCode: 1,
    reason: "exited",
  });
});
