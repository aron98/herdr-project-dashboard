import { describe, expect, test } from "bun:test";
import { Topology } from "../nodes/topology.ts";
import { answer, FakeTransport, recordedEvents } from "./fixtures.test-helpers.ts";
import { machinePath, qualifyAddress } from "./hc-protocol.ts";
import { HcRuntime } from "./hc-runtime.ts";
import type { Json } from "./hc-transport.ts";
import { type EventCursor, RuntimeError, type RuntimeEvent } from "./types.ts";

/** `self` is control and worker; `gpu-box` is the machine `server` (spike S3). */
const topology = Topology.fromConfig({
  nodes: {
    self: { roles: ["control", "worker"] },
    "gpu-box": { roles: ["worker"], runtime: "server" },
  },
});

const NOW_MS = 1796108300000;

function setup() {
  const transport = new FakeTransport();
  return { transport, runtime: new HcRuntime(topology, { transport, now: () => NOW_MS }) };
}

async function rejection(promise: Promise<unknown>): Promise<RuntimeError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RuntimeError) return error;
    throw error;
  }
  throw new Error("expected a RuntimeError");
}

describe("start", () => {
  test("starts a kept terminal without a parent on the control node", async () => {
    const { transport, runtime } = setup();
    const info = await runtime.start("self", ["sh", "-c", "echo $FOO; sleep 30"], {
      cwd: "/tmp",
      labels: { "board.run": "rec2" },
      env: { FOO: "bar" },
    });
    expect(transport.calls).toEqual([
      {
        method: "terminal.run",
        params: {
          argv: ["sh", "-c", "echo $FOO; sleep 30"],
          keep: true,
          no_parent: true,
          no_notify: true,
          labels: { "board.run": "rec2" },
          env: { FOO: "bar" },
          cwd: "/tmp",
        },
        options: undefined,
      },
    ]);
    expect(info).toMatchObject({
      address: "t8f",
      node: "self",
      machine: undefined,
      state: "live",
      parent: null,
      labels: { "board.run": "rec2" },
      pid: 3861433,
      createdMs: 1796108290784,
    });
  });

  test("starts on a worker's machine and gives the full address", async () => {
    const { transport, runtime } = setup();
    transport.reply("terminal.run", "terminal.run.remote");
    const info = await runtime.start("gpu-box", ["claude"], { name: "dash-2" });
    expect(transport.calls[0]?.params).toMatchObject({
      on: "server",
      no_parent: true,
      keep: true,
      name: "dash-2",
    });
    expect(info.address).toBe("server/t7c");
    expect(info.node).toBe("gpu-box");
    expect(info.machine).toBe("server");
  });

  test("self names the control node", async () => {
    const t = Topology.fromConfig({ nodes: { homelab: { roles: ["control", "worker"] } } });
    const transport = new FakeTransport();
    const info = await new HcRuntime(t, { transport }).start("self", ["true"]);
    expect(transport.calls[0]?.params.on).toBeUndefined();
    expect(info.node).toBe("homelab");
  });

  test("an unknown node is refused before hc is asked", async () => {
    const { transport, runtime } = setup();
    const error = await rejection(runtime.start("nowhere", ["true"]));
    expect(error.kind).toBe("unknown_node");
    expect(transport.calls).toEqual([]);
  });

  test("herdr-core's errors keep their kind and hint", async () => {
    const { transport, runtime } = setup();
    transport.reply("terminal.run", "terminal.run.machine_unknown");
    const error = await rejection(runtime.start("gpu-box", ["true"]));
    expect(error.kind).toBe("machine_unknown");
    expect(error.message).toBe('unknown machine "gpu-box"');
    expect(error.hint).toContain("hc machine add");
  });

  test("an empty argv is refused", async () => {
    const { runtime } = setup();
    expect((await rejection(runtime.start("self", []))).kind).toBe("invalid_params");
  });
});

describe("exec", () => {
  test("runs on the node and decodes the output", async () => {
    const { transport, runtime } = setup();
    const result = await runtime.exec("gpu-box", ["sh", "-c", "echo $FOO; pwd"], {
      cwd: "/tmp",
      env: { FOO: "bar" },
    });
    expect(result).toEqual({
      code: 0,
      signal: null,
      stdout: "bar\n/tmp\n",
      stderr: "",
      timedOut: false,
      truncated: false,
      ms: 8,
    });
    expect(transport.calls[0]).toEqual({
      method: "machine.exec",
      params: {
        argv: ["sh", "-c", "echo $FOO; pwd"],
        timeout: 60,
        on: "server",
        cwd: "/tmp",
        env: { FOO: "bar" },
      },
      options: { timeoutMs: 75_000 },
    });
  });

  test("a nonzero exit is a result", async () => {
    const { transport, runtime } = setup();
    transport.reply("machine.exec", "machine.exec.failed");
    const result = await runtime.exec("self", ["false"], { timeoutSeconds: 300 });
    expect(result.code).toBe(3);
    expect(result.stderr).toBe("err\n");
    expect(transport.calls[0]?.params.on).toBeUndefined();
    expect(transport.calls[0]?.params.timeout).toBe(300);
    expect(transport.calls[0]?.options?.timeoutMs).toBe(315_000);
  });
});

describe("list", () => {
  test("lists terminals on every node, finished ones too", async () => {
    const { transport, runtime } = setup();
    const terminals = await runtime.list(undefined, { "board.project": "dash" });
    expect(transport.calls[0]?.params).toEqual({ all: true, labels: { "board.project": "dash" } });
    expect(terminals.map((t) => [t.address, t.node, t.state])).toEqual([
      ["t1m", "self", "live"],
      ["t8d", "self", "finished"],
      ["server/t7c", "gpu-box", "live"],
    ]);
    const [, finished, remote] = terminals;
    expect(finished).toMatchObject({
      exitCode: 0,
      reason: "exited",
      finishedMs: 1796108214436,
      status: null,
      labels: { "board.run": "rec1", "board.ticket": "DASH-1" },
    });
    expect(remote).toMatchObject({
      status: { state: "blocked", app: "claude-code", kind: "question" },
      turn: 3,
      parent: null,
    });
  });

  test("filters by node", async () => {
    const { runtime } = setup();
    expect((await runtime.list("gpu-box")).map((t) => t.address)).toEqual(["server/t7c"]);
    expect((await runtime.list("self")).map((t) => t.address)).toEqual(["t1m", "t8d"]);
  });
});

describe("machines", () => {
  test("lists the machines with their state", async () => {
    const { runtime } = setup();
    const machines = await runtime.machines();
    expect(machines.map((m) => [m.name, m.state, m.why])).toEqual([
      ["server", "connected", null],
      ["gpu-box", "unreachable", "ssh: connect to host gpu-box port 22: No route to host"],
      ["build-vm", "needs_login", "password required"],
    ]);
    expect(machines[1]).toMatchObject({ via: true, target: "ssh -J dev@homelab dev@gpu-box" });
  });
});

describe("talking to terminals", () => {
  test("send types text and reports the turn", async () => {
    const { transport, runtime } = setup();
    expect(await runtime.send("t8d", "yes", { force: true })).toEqual({
      turn: 1,
      status: "blocked",
      started: true,
    });
    expect(transport.calls[0]?.params).toEqual({ terminal: "t8d", text: "yes", force: true });
  });

  test("send to a blocked agent fails with kind blocked", async () => {
    const { transport, runtime } = setup();
    transport.reply("terminal.send", "terminal.send.blocked");
    const error = await rejection(runtime.send("t8d", "hello"));
    expect(error.kind).toBe("blocked");
    expect(transport.calls[0]?.params).toEqual({ terminal: "t8d", text: "hello" });
  });

  test("keys presses named keys", async () => {
    const { transport, runtime } = setup();
    await runtime.keys("server/t7c", ["y", "enter"]);
    expect(transport.calls[0]).toMatchObject({
      method: "terminal.keys",
      params: { terminal: "server/t7c", keys: ["y", "enter"] },
    });
    await runtime.keys("server/t7c", []);
    expect(transport.calls).toHaveLength(1);
  });

  test("read returns the screen and history", async () => {
    const { transport, runtime } = setup();
    const result = await runtime.read("t8d", 2000);
    expect(result.complete).toBe(true);
    expect(result.text).toStartWith("fake agent started in /tmp\nTASK=DASH-1\n");
    expect(transport.calls[0]?.params).toEqual({ terminal: "t8d", lines: 2000 });
  });

  test("kill returns the ended terminal", async () => {
    const { runtime } = setup();
    const info = await runtime.kill("t8d");
    expect(info).toMatchObject({ state: "finished", reason: "killed", signal: 1 });
  });

  test("kill of a remote terminal gives its full address", async () => {
    // herdr-core's record carries the address on its own core (`t8d`).
    const { transport, runtime } = setup();
    const info = await runtime.kill("server/t8d");
    expect(transport.calls[0]?.params).toEqual({ terminal: "server/t8d" });
    expect(info).toMatchObject({ address: "server/t8d", node: "gpu-box", machine: "server" });
  });

  test("kill of an unknown terminal fails with not_found", async () => {
    const { transport, runtime } = setup();
    transport.reply("terminal.kill", "terminal.kill.not_found");
    expect((await rejection(runtime.kill("t-nope"))).kind).toBe("not_found");
  });

  test("attach checks the terminal, then opens the stream", async () => {
    const { transport, runtime } = setup();
    transport.reply("terminal.get", "terminal.get.live");
    await runtime.attach("t8d", { cols: 80, rows: 24, history: 2000 });
    expect(transport.calls[0]).toMatchObject({
      method: "terminal.get",
      params: { terminal: "t8d" },
    });
    expect(transport.attached).toEqual([
      { terminal: "t8d", options: { cols: 80, rows: 24, history: 2000 } },
    ]);
  });

  test("attach checks a remote terminal at its full address", async () => {
    const { transport, runtime } = setup();
    transport.reply("terminal.get", "terminal.get.finished");
    const error = await rejection(runtime.attach("server/t8d", { cols: 80, rows: 24 }));
    expect(error.kind).toBe("finished");
    expect(error.message).toBe("server/t8d has finished");
    expect(transport.calls[0]?.params).toEqual({ terminal: "server/t8d" });
  });

  test("attach to a finished terminal fails", async () => {
    const { transport, runtime } = setup();
    transport.reply("terminal.get", "terminal.get.finished");
    const error = await rejection(runtime.attach("t8d", { cols: 80, rows: 24 }));
    expect(error.kind).toBe("finished");
    expect(transport.attached).toEqual([]);
  });

  test("a garbled answer is a protocol error", async () => {
    const transport = new FakeTransport();
    transport.call = async () => ({ terminals: "nope" });
    const runtime = new HcRuntime(topology, { transport });
    expect((await rejection(runtime.list())).kind).toBe("protocol");
  });
});

describe("terminal addresses", () => {
  test.each([
    ["t7", undefined, "t7"],
    ["t7", "server", "server/t7"],
    ["server/t7", "server", "server/t7"],
    ["t7", "server/inner", "server/inner/t7"],
  ])("%s on %s is %s", (address, machine, expected) => {
    expect(qualifyAddress(address, machine)).toBe(expected);
  });

  test.each([
    ["t7", undefined],
    ["server/t7", "server"],
    ["server/inner/t7", "server/inner"],
  ])("the machine of %s is %s", (address, machine) => {
    expect(machinePath(address)).toBe(machine);
  });
});

describe("events", () => {
  /** The recorded server.status: core 0123…, pid 3695121, up 76340656 ms at NOW_MS. */
  const EPOCH = {
    id: "0123456789abcdef0123456789abcdef",
    pid: 3695121,
    startedMs: NOW_MS - 76340656,
  };

  function follow(
    name: "events-local" | "events-remote.constructed",
    options: { cursor?: EventCursor; status?: Json } = {},
  ) {
    const { transport, runtime } = setup();
    const events: RuntimeEvent[] = [];
    const stream = runtime.events(
      { labels: { "board.run": "rec1" }, ...(options.cursor ? { cursor: options.cursor } : {}) },
      (event) => events.push(event),
    );
    transport.subscription?.push(options.status ?? answer("server.status"));
    for (const message of recordedEvents(name)) transport.subscription?.push(message);
    return { transport, stream, events };
  }

  function status(changes: { pid?: number; uptime_ms?: number }): Json {
    const recorded = answer("server.status") as { result: Json };
    return { ...recorded, result: { ...recorded.result, ...changes } };
  }

  test("delivers the snapshot and every change of a run, in order", async () => {
    const { transport, stream, events } = follow("events-local");
    expect(transport.subscription?.params).toEqual({ labels: { "board.run": "rec1" } });
    expect(await stream.ready).toEqual({ epoch: EPOCH, seq: 988 });
    expect(events.map((e) => (e.type === "snapshot" ? "snapshot" : `${e.seq} ${e.type}`))).toEqual([
      "snapshot",
      "989 created",
      "990 status",
      "991 foreground",
      "993 labels",
      "995 status",
      "996 turn",
      "997 status",
      "998 status",
      "999 turn",
      "1000 status",
      "1001 finished",
    ]);
    expect(events[0]).toEqual({ type: "snapshot", seq: 988, terminals: [], restarted: false });
    expect(events[1]).toMatchObject({
      type: "created",
      terminal: "t8d",
      node: "self",
      info: { parent: null, labels: { "herdr.tab": "DASH-1" }, state: "live" },
    });
    const statuses = events.flatMap((e) => (e.type === "status" ? [e.status?.state ?? null] : []));
    expect(statuses).toEqual(["working", "blocked", "working", "idle", null]);
    expect(events[6]).toMatchObject({ type: "turn", turn: 1, state: "blocked" });
    expect(events[4]).toMatchObject({ type: "labels", labels: { where: "tmp / 1" } });
    expect(events[3]).toMatchObject({ type: "foreground", foreground: { name: "fake.sh" } });
    expect(events.at(-1)).toEqual({
      type: "finished",
      seq: 1001,
      terminal: "t8d",
      node: "self",
      exitCode: 0,
      signal: null,
      reason: "exited",
      finishedMs: 1796108214436,
    });
    // The heartbeat after it carries no change but isn't an event either.
    expect(stream.cursor).toEqual({ epoch: EPOCH, seq: 1001 });
  });

  test("maps terminals on other machines to their node", async () => {
    const { events } = follow("events-remote.constructed");
    const created = events[1];
    expect(created).toMatchObject({ type: "created", terminal: "server/t7c", node: "gpu-box" });
    if (created?.type !== "created") throw new Error("expected created");
    expect(created.info.address).toBe("server/t7c");
    expect(created.info.machine).toBe("server");
    expect(events.every((e) => e.type === "snapshot" || e.node === "gpu-box")).toBe(true);
  });

  test("a cursor of the same process continues without a restart", () => {
    const { events } = follow("events-local", { cursor: { epoch: EPOCH, seq: 900 } });
    expect(events[0]).toMatchObject({ type: "snapshot", seq: 988, restarted: false });
    expect(events).toHaveLength(12);
  });

  test("the same process read a little later is still the same", () => {
    const later = { ...EPOCH, startedMs: EPOCH.startedMs + 1500 };
    const { events } = follow("events-local", { cursor: { epoch: later, seq: 900 } });
    expect(events[0]).toMatchObject({ restarted: false });
  });

  // Regression (PR #100 review): a cursor from before a herdr-core restart
  // must not swallow the new process's events.
  test("a cursor ahead of the snapshot means herdr-core restarted; no event is dropped", () => {
    const { events } = follow("events-local", { cursor: { epoch: EPOCH, seq: 50_000 } });
    expect(events[0]).toMatchObject({ type: "snapshot", seq: 988, restarted: true });
    expect(events.map((e) => e.seq)).toEqual([
      988, 989, 990, 991, 993, 995, 996, 997, 998, 999, 1000, 1001,
    ]);
  });

  test("another core process (new pid) means a restart, whatever the seq", () => {
    const { events, stream } = follow("events-local", {
      cursor: { epoch: { ...EPOCH, pid: 42 }, seq: 10 },
    });
    expect(events[0]).toMatchObject({ restarted: true });
    expect(events).toHaveLength(12);
    expect(stream.cursor?.epoch.pid).toBe(3695121);
  });

  test("a process that started at another time is a restart, even with the same pid", () => {
    const { events } = follow("events-local", {
      cursor: { epoch: EPOCH, seq: 10 },
      status: status({ uptime_ms: 1_000 }),
    });
    expect(events[0]).toMatchObject({ restarted: true });
  });

  test("ready gives the cursor of the snapshot's process", async () => {
    const { transport, runtime } = setup();
    const events: RuntimeEvent[] = [];
    const stream = runtime.events({}, (event) => events.push(event));
    transport.subscription?.push(answer("server.status"));
    const [first] = recordedEvents("events-local");
    transport.subscription?.push(first as Json);
    expect((await stream.ready).epoch).toEqual(EPOCH);
  });

  test("an unreadable server status fails the subscription", async () => {
    const { transport, runtime } = setup();
    const stream = runtime.events({}, () => {});
    transport.subscription?.push({ id: 0, jsonrpc: "2.0", result: { pid: 1 } });
    transport.subscription?.push(recordedEvents("events-local")[0] as Json);
    expect((await rejection(stream.ready)).kind).toBe("protocol");
    expect((await stream.closed).error?.kind).toBe("protocol");
  });

  test("a missed notification brings a fresh snapshot", () => {
    const { transport, events } = follow("events-local");
    transport.subscription?.push({
      jsonrpc: "2.0",
      method: "missed",
      params: { seq: 1200, terminals: [{ ...base(), address: "t8d" }] },
    });
    // herdr-core: after a missed snapshot, ignore events not above its seq.
    transport.subscription?.push(eventMessage(1100, "turn", { state: "idle", turn: 9 }));
    transport.subscription?.push(eventMessage(1201, "turn", { state: "idle", turn: 9 }));
    expect(events.slice(-2).map((e) => [e.type, e.seq])).toEqual([
      ["snapshot", 1200],
      ["turn", 1201],
    ]);
  });

  test("unknown event types pass through as other", () => {
    const { transport, events } = follow("events-local");
    transport.subscription?.push(eventMessage(1002, "removed", {}));
    expect(events.at(-1)).toMatchObject({ type: "other", kind: "removed", seq: 1002 });
  });

  test("a broken event is skipped, the stream goes on", () => {
    const { transport, events } = follow("events-local");
    const count = events.length;
    const error = console.error;
    console.error = () => {};
    try {
      transport.subscription?.push({ jsonrpc: "2.0", method: "event", params: { type: "status" } });
    } finally {
      console.error = error;
    }
    transport.subscription?.push(eventMessage(1003, "turn", { state: "idle", turn: 3 }));
    expect(events.length).toBe(count + 1);
  });

  test("closed reports the error that ended the stream", async () => {
    const { transport, stream } = follow("events-local");
    transport.subscription?.end(
      new RuntimeError("unavailable", "herdr-core ended the event stream"),
    );
    const { error } = await stream.closed;
    expect(error?.kind).toBe("unavailable");
  });

  test("closing before the snapshot ends it without an error", async () => {
    const { transport, runtime } = setup();
    const stream = runtime.events({}, () => {});
    stream.close();
    transport.subscription?.end();
    expect(await stream.closed).toEqual({});
  });

  test("close ends it without an error", async () => {
    const { stream } = follow("events-local");
    stream.close();
    expect(await stream.closed).toEqual({});
  });
});

function base() {
  return { labels: {}, argv: [], cwd: "/", state: "live", created_ms: 0, screen: "exact" };
}

function eventMessage(seq: number, type: string, data: Record<string, unknown>) {
  return { jsonrpc: "2.0", method: "event", params: { seq, terminal: "t8d", type, data } };
}
