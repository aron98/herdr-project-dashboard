/** The in-process fake runtime behaves like herdr-core behind the adapter. */
import { describe, expect, test } from "bun:test";
import { Topology } from "../../packages/engine/nodes/topology.ts";
import {
  answer,
  FakeTransport,
  recordedEvents,
} from "../../packages/engine/runtime/fixtures.test-helpers.ts";
import { HcRuntime } from "../../packages/engine/runtime/hc-runtime.ts";
import {
  type EventCursor,
  type EventFilter,
  RuntimeError,
  type RuntimeEvent,
} from "../../packages/engine/runtime/types.ts";
import { FakeRuntime } from "./runtime.ts";

const topology = Topology.fromConfig({
  nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
});

function subscribe(runtime: FakeRuntime, labels?: Record<string, string>, cursor?: EventCursor) {
  const events: RuntimeEvent[] = [];
  const filter: EventFilter = {};
  if (labels) filter.labels = labels;
  if (cursor) filter.cursor = cursor;
  const stream = runtime.events(filter, (event) => events.push(event));
  return { events, stream };
}

/** An event without the parts that differ between the fake and a recording. */
function shape(event: RuntimeEvent): unknown {
  switch (event.type) {
    case "snapshot":
      return { type: event.type, terminals: event.terminals.length };
    case "status":
      return { type: event.type, state: event.status?.state ?? null };
    case "turn":
      return { type: event.type, turn: event.turn, state: event.state };
    case "finished":
      return { type: event.type, exitCode: event.exitCode, reason: event.reason };
    default:
      return { type: event.type };
  }
}

describe("terminals", () => {
  test("start records the call and gives addresses as herdr-core does", async () => {
    const runtime = new FakeRuntime({ topology, now: () => 5_000 });
    const local = await runtime.start("self", ["agent"], {
      cwd: "/work",
      labels: { "board.run": "r1" },
      env: { BOARD_RUN: "r1" },
    });
    const remote = await runtime.start("gpu-box", ["agent"]);
    expect(local).toMatchObject({
      address: "t1",
      node: "self",
      machine: undefined,
      labels: { "board.run": "r1" },
      cwd: "/work",
      state: "live",
      status: null,
      turn: 0,
      parent: null,
      createdMs: 5_000,
    });
    expect(remote).toMatchObject({ address: "gpu-box/t2", node: "gpu-box", machine: "gpu-box" });
    expect(runtime.terminal("t1").env).toEqual({ BOARD_RUN: "r1" });
    expect(runtime.callsOf("start").map((c) => [c.node, c.argv])).toEqual([
      ["self", ["agent"]],
      ["gpu-box", ["agent"]],
    ]);
  });

  test("status changes count turns when leaving working", async () => {
    const runtime = new FakeRuntime();
    const { address } = await runtime.start("self", ["agent"]);
    const terminal = runtime.terminal(address);
    terminal.status("working").status("blocked", { kind: "permission" });
    expect(terminal.info.turn).toBe(1);
    terminal.status("working").status("idle");
    expect(terminal.info).toMatchObject({ turn: 2, status: { state: "idle" } });
    terminal.status("done");
    expect(terminal.info.turn).toBe(2);
  });

  test("list filters by labels and node, and includes finished terminals", async () => {
    const runtime = new FakeRuntime({ topology });
    await runtime.start("self", ["a"], { labels: { "board.run": "r1" } });
    await runtime.start("gpu-box", ["b"], { labels: { "board.run": "r2" } });
    await runtime.start("self", ["c"]);
    runtime.terminal("t1").exit(0);
    expect((await runtime.list(undefined, { "board.run": "r1" })).map((t) => t.state)).toEqual([
      "finished",
    ]);
    expect((await runtime.list("gpu-box")).map((t) => t.address)).toEqual(["gpu-box/t2"]);
    expect((await runtime.list()).length).toBe(3);
    runtime.machine("gpu-box", "unreachable", "no route to host");
    expect((await runtime.list()).map((t) => t.address)).toEqual(["t1", "t3"]);
  });

  test("send pastes text, refuses a blocked program unless forced, and tells whether it started", async () => {
    const runtime = new FakeRuntime().program("agent", {
      send(terminal) {
        terminal.status("working");
      },
    });
    const { address } = await runtime.start("self", ["agent"]);
    expect(await runtime.send(address, "do it")).toEqual({
      turn: 0,
      status: "working",
      started: true,
    });
    runtime.terminal(address).status("blocked");
    const refused = await runtime.send(address, "yes").catch((e: RuntimeError) => e);
    expect(refused).toBeInstanceOf(RuntimeError);
    expect((refused as RuntimeError).kind).toBe("blocked");
    await runtime.send(address, "yes", { force: true });
    expect(runtime.terminal(address).sent).toEqual(["do it", "yes"]);
    expect((await runtime.read(address)).text).toBe("do it\nyes");
  });

  test("a program that never reports status gives started null", async () => {
    const runtime = new FakeRuntime();
    const { address } = await runtime.start("self", ["sh"]);
    expect(await runtime.send(address, "ls")).toEqual({ turn: 0, status: null, started: null });
  });

  test("keys, read and attach reach the program", async () => {
    const runtime = new FakeRuntime().program("agent", {
      keys(terminal, keys) {
        terminal.print(`pressed ${keys.join(" ")}`);
      },
    });
    const { address } = await runtime.start("self", ["agent"]);
    const session = await runtime.attach(address, { cols: 80, rows: 24 });
    const painted: string[] = [];
    session.onData((data) => painted.push(new TextDecoder().decode(data)));
    await runtime.keys(address, ["esc", "enter"]);
    session.write("hello");
    session.close();
    runtime.terminal(address).print("after close");
    expect(runtime.terminal(address).pressed).toEqual([["esc", "enter"]]);
    expect(runtime.terminal(address).typed).toEqual(["hello"]);
    expect(painted).toEqual(["pressed esc enter"]);
    expect((await runtime.read(address)).text).toBe("pressed esc enter\nafter close");
  });

  test("kill hangs the program up and finished terminals refuse input", async () => {
    const runtime = new FakeRuntime();
    const { address } = await runtime.start("self", ["agent"]);
    runtime.terminal(address).status("working");
    const killed = await runtime.kill(address);
    expect(killed).toMatchObject({
      state: "finished",
      status: null,
      signal: 1,
      exitCode: null,
      reason: "killed",
    });
    expect(killed.finishedMs).toBeNumber();
    for (const call of [
      () => runtime.send(address, "x"),
      () => runtime.keys(address, ["a"]),
      () => runtime.attach(address, { cols: 80, rows: 24 }),
    ]) {
      expect(((await call().catch((e) => e)) as RuntimeError).kind).toBe("finished");
    }
    expect(((await runtime.kill("t-nope").catch((e) => e)) as RuntimeError).kind).toBe("not_found");
  });

  test("names are unique among live terminals", async () => {
    const runtime = new FakeRuntime();
    await runtime.start("self", ["a"], { name: "board-engine" });
    const taken = await runtime.start("self", ["b"], { name: "board-engine" }).catch((e) => e);
    expect((taken as RuntimeError).kind).toBe("invalid_params");
    runtime.terminal("t1").exit();
    await runtime.start("self", ["b"], { name: "board-engine" });
  });
});

describe("nodes and failures", () => {
  test("unknown nodes, unknown and unreachable machines fail as the adapter does", async () => {
    const runtime = new FakeRuntime({ topology });
    const kind = async (p: Promise<unknown>) => ((await p.catch((e) => e)) as RuntimeError).kind;
    expect(await kind(runtime.start("nowhere", ["a"]))).toBe("unknown_node");
    runtime.machine("gpu-box", "unreachable", "no route to host");
    expect(await kind(runtime.exec("gpu-box", ["git", "fetch"]))).toBe("unavailable");
    expect((await runtime.machines())[0]).toMatchObject({
      name: "gpu-box",
      state: "unreachable",
      why: "no route to host",
    });
    runtime.forgetMachine("gpu-box");
    expect(await kind(runtime.start("gpu-box", ["a"]))).toBe("machine_unknown");
    expect(await runtime.machines()).toEqual([]);
  });

  test("listing an unreachable worker answers with its terminals as they were (stale)", async () => {
    const runtime = new FakeRuntime({ topology });
    const started = await runtime.start("gpu-box", ["agent"], { labels: { "board.run": "r1" } });
    runtime.machine("gpu-box", "unreachable", "no route to host");
    runtime.terminal(started.address).exit(2);
    const stale = await runtime.list("gpu-box", { "board.run": "r1" });
    expect(stale.map((t) => t.state)).toEqual(["live"]);
    expect(await runtime.list()).toEqual([]);
    runtime.machine("gpu-box", "connected");
    expect((await runtime.list("gpu-box")).map((t) => t.exitCode)).toEqual([2]);
  });

  test("exec answers with the handler's result, completed", async () => {
    const runtime = new FakeRuntime().onExec((_node, argv) =>
      argv[0] === "false" ? { code: 1, stderr: "nope" } : { stdout: argv.join(" ") },
    );
    expect(await runtime.exec("self", ["echo", "hi"], { cwd: "/w" })).toMatchObject({
      code: 0,
      stdout: "echo hi",
      timedOut: false,
    });
    expect(await runtime.exec("self", ["false"])).toMatchObject({ code: 1, stderr: "nope" });
    expect(runtime.callsOf("exec")[0]?.options).toEqual({ cwd: "/w" });
  });

  test("failNext fails one call; coreDown fails all of them", async () => {
    const runtime = new FakeRuntime();
    runtime.failNext("list", new RuntimeError("timeout", "slow"));
    expect(((await runtime.list().catch((e) => e)) as RuntimeError).kind).toBe("timeout");
    expect(await runtime.list()).toEqual([]);
    runtime.coreDown();
    expect(((await runtime.machines().catch((e) => e)) as RuntimeError).kind).toBe("unavailable");
    const { stream } = subscribe(runtime);
    expect(((await stream.ready.catch((e) => e)) as RuntimeError).kind).toBe("unavailable");
    expect((await stream.closed).error?.kind).toBe("unavailable");
    runtime.coreUp();
    expect(await runtime.list()).toEqual([]);
  });
});

describe("events", () => {
  test("a subscription starts with a snapshot, then follows changes with rising seq", async () => {
    const runtime = new FakeRuntime({ topology, seq: 40 });
    await runtime.start("self", ["old"], { labels: { "board.project": "dash" } });
    const { events, stream } = subscribe(runtime, { "board.project": "dash" });
    const cursor = await stream.ready;
    expect(cursor.seq).toBe(41);
    expect(events).toEqual([
      expect.objectContaining({ type: "snapshot", seq: 41, restarted: false }),
    ]);
    const { address } = await runtime.start("gpu-box", ["agent"], {
      labels: { "board.project": "dash", "board.run": "r1" },
    });
    await runtime.start("self", ["other"], { labels: { "board.project": "gateway" } });
    runtime.terminal(address).status("working").status("idle");
    runtime.terminal(address).labels({ "board.project": "dash", where: "x" });
    runtime.terminal(address).foreground({ pid: 1, name: "git", argv: ["git"], cwd: "/" });
    runtime.terminal(address).exit(0);
    await runtime.settle();
    const changes = events.slice(1);
    expect(changes.map(shape)).toEqual([
      { type: "created" },
      { type: "status", state: "working" },
      { type: "status", state: "idle" },
      { type: "turn", turn: 1, state: "idle" },
      { type: "labels" },
      { type: "foreground" },
      { type: "status", state: null },
      { type: "finished", exitCode: 0, reason: "exited" },
    ]);
    const seqs = changes.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(changes.every((e) => "node" in e && e.node === "gpu-box")).toBe(true);
    expect(stream.cursor?.seq).toBe(seqs.at(-1));
  });

  test("events come after the call that caused them, not during it", async () => {
    const runtime = new FakeRuntime();
    const { events, stream } = subscribe(runtime);
    await stream.ready;
    await runtime.start("self", ["a"]);
    expect(events.length).toBe(1);
    await runtime.settle();
    expect(events.length).toBe(2);
  });

  test("a restart ends streams; a new subscription with the old cursor says restarted", async () => {
    const runtime = new FakeRuntime({ seq: 500 });
    const first = subscribe(runtime);
    await first.stream.ready;
    await runtime.start("self", ["agent"]);
    await runtime.settle();
    const cursor = first.stream.cursor as EventCursor;
    runtime.restartCore(3);
    expect((await first.stream.closed).error?.kind).toBe("unavailable");
    const second = subscribe(runtime, undefined, cursor);
    await second.stream.ready;
    expect(second.events[0]).toMatchObject({ type: "snapshot", seq: 3, restarted: true });
    expect(second.events[0]?.type === "snapshot" && second.events[0].terminals.length).toBe(1);
    // The same process, at or behind the snapshot: not a restart.
    const third = subscribe(runtime, undefined, second.stream.cursor);
    await third.stream.ready;
    expect(third.events[0]).toMatchObject({ type: "snapshot", restarted: false });
  });

  test("a machine that isn't connected sends no events; reconnecting sends a snapshot", async () => {
    // Regression (PR #105 review): events used to reach subscribers anyway.
    const runtime = new FakeRuntime({ topology });
    const { events, stream } = subscribe(runtime);
    await stream.ready;
    const { address } = await runtime.start("gpu-box", ["agent"]);
    await runtime.settle();
    runtime.machine("gpu-box", "unreachable", "no route to host");
    runtime.terminal(address).status("working").status("idle");
    await runtime.settle();
    expect(events.map((e) => e.type)).toEqual(["snapshot", "created"]);
    runtime.machine("gpu-box", "connected");
    await runtime.settle();
    const last = events.at(-1);
    expect(last?.type).toBe("snapshot");
    expect(last?.type === "snapshot" && last.terminals.map((t) => [t.address, t.turn])).toEqual([
      [address, 1],
    ]);
    runtime.terminal(address).status("working");
    await runtime.settle();
    expect(events.at(-1)).toMatchObject({ type: "status", terminal: address });
  });

  test("missed events bring a fresh snapshot", async () => {
    const runtime = new FakeRuntime();
    const { events, stream } = subscribe(runtime);
    await stream.ready;
    await runtime.start("self", ["agent"]);
    runtime.missed();
    await runtime.settle();
    expect(events.map((e) => e.type)).toEqual(["snapshot", "created", "snapshot"]);
  });

  test("closing a stream stops delivery and resolves closed without an error", async () => {
    const runtime = new FakeRuntime();
    const { events, stream } = subscribe(runtime);
    await stream.ready;
    stream.close();
    await runtime.start("self", ["agent"]);
    await runtime.settle();
    expect(events.length).toBe(1);
    expect(await stream.closed).toEqual({});
  });

  test("the fake's events match herdr-core's recorded ones, as the adapter reads them", async () => {
    // The recording (fixtures/events-local.jsonl): a fake agent that starts
    // working, blocks, works again, goes idle and exits.
    const transport = new FakeTransport();
    const recorded: RuntimeEvent[] = [];
    const real = new HcRuntime(Topology.fromConfig(), { transport, now: () => 0 });
    real.events({}, (event) => recorded.push(event));
    transport.subscription?.push(answer("server.status"));
    for (const message of recordedEvents("events-local")) transport.subscription?.push(message);

    const runtime = new FakeRuntime();
    const { events, stream } = subscribe(runtime);
    await stream.ready;
    const { address } = await runtime.start("self", ["fake-agent"], {
      labels: { "board.run": "rec1" },
    });
    const agent = runtime.terminal(address);
    agent.status("working", { app: "fake-agent" });
    agent.foreground({ pid: 2, name: "fake.sh", argv: ["/bin/sh"], cwd: "/tmp" });
    agent.labels({ "board.run": "rec1", where: "tmp / 1" });
    agent.status("blocked", { app: "fake-agent" });
    agent.status("working", { app: "fake-agent" });
    agent.status("idle", { app: "fake-agent" });
    agent.exit(0);
    await runtime.settle();

    expect(events.slice(1).map(shape)).toEqual(recorded.slice(1).map(shape));
    expect(recorded.length).toBeGreaterThan(5);
  });
});

describe("programs", () => {
  test("a program reacts to start and send, and settle waits for it", async () => {
    const runtime = new FakeRuntime().program("agent", {
      start(terminal) {
        terminal.print("ready").status("idle");
      },
      async send(terminal, text) {
        terminal.status("working");
        await Bun.sleep(5);
        terminal.print(`did ${text}`).status("done");
      },
    });
    const { address } = await runtime.start("self", ["agent", "--model", "x"]);
    expect(runtime.terminal(address).info.status).toBeNull();
    await runtime.settle();
    expect(runtime.terminal(address).info.status?.state).toBe("idle");
    const sent = await runtime.send(address, "task");
    expect(sent).toEqual({ turn: 0, status: "done", started: false });
    expect(runtime.terminal(address).info.turn).toBe(1);
    expect((await runtime.read(address)).text).toBe("ready\ntask\ndid task");
  });

  test("settle rejects with an error a start hook threw, once", async () => {
    // Regression (PR #105 review): such errors used to be swallowed.
    const runtime = new FakeRuntime().program("agent", {
      start() {
        throw new Error("boom");
      },
    });
    await runtime.start("self", ["agent"]);
    await expect(runtime.settle()).rejects.toThrow("boom");
    await runtime.settle();
  });

  test("an error a send hook throws fails the send", async () => {
    const runtime = new FakeRuntime().program("agent", {
      send() {
        throw new Error("bad input");
      },
    });
    const { address } = await runtime.start("self", ["agent"]);
    await expect(runtime.send(address, "x")).rejects.toThrow("bad input");
    await runtime.settle();
  });

  test("the latest program registered for an argv wins", async () => {
    const seen: string[] = [];
    const runtime = new FakeRuntime()
      .program(() => true, { start: () => void seen.push("any") })
      .program("agent", { start: () => void seen.push("agent") });
    await runtime.start("self", ["agent"]);
    await runtime.start("self", ["sh"]);
    await runtime.settle();
    expect(seen).toEqual(["agent", "any"]);
  });
});
