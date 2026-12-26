/** The real transport, against the fake `hc` in test/fake-runtime. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Topology } from "../nodes/topology.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { ANSWERS } from "./fixtures.test-helpers.ts";
import { HcRuntime } from "./hc-runtime.ts";
import { type ConnectProcess, SpawnHcTransport } from "./hc-transport.ts";
import { mayHaveHappened, RuntimeError, type RuntimeEvent } from "./types.ts";

const FAKE_HC = join(import.meta.dir, "../../../test/fake-runtime/hc");
const EVENTS = join(import.meta.dir, "fixtures/events-local.jsonl");

let dir: string;
let log: string;
let transport: SpawnHcTransport;

beforeEach(async () => {
  dir = await tempDir();
  log = join(dir, "calls.jsonl");
  const answers = join(dir, "answers.json");
  await writeFile(
    answers,
    JSON.stringify({
      "terminal.list": ANSWERS["terminal.list"],
      "machine.exec": ANSWERS["machine.exec"],
      "terminal.send": ANSWERS["terminal.send.blocked"],
      "server.status": ANSWERS["server.status"],
    }),
  );
  transport = new SpawnHcTransport({
    bin: FAKE_HC,
    env: {
      BUN: process.execPath,
      FAKE_HC_ANSWERS: answers,
      FAKE_HC_EVENTS: EVENTS,
      FAKE_HC_LOG: log,
    },
  });
});
afterEach(async () => {
  await removeDir(dir);
});

async function rejection(promise: Promise<unknown>): Promise<RuntimeError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RuntimeError) return error;
    throw error;
  }
  throw new Error("expected a RuntimeError");
}

describe("calls over hc connect", () => {
  test("sends one JSON-RPC request and returns its result", async () => {
    const result = await transport.call("machine.exec", { argv: ["pwd"] });
    expect(result).toEqual((ANSWERS["machine.exec"] as { result: unknown }).result);
    const requests = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(requests).toEqual([
      { jsonrpc: "2.0", id: 1, method: "machine.exec", params: { argv: ["pwd"] } },
    ]);
  });

  test("the runtime works end to end through it", async () => {
    const runtime = new HcRuntime(Topology.fromConfig({}), { transport });
    const terminals = await runtime.list();
    expect(terminals.map((t) => t.address)).toEqual(["t1m", "t8d", "server/t7c"]);
  });

  test("an error answer becomes a RuntimeError with herdr-core's kind", async () => {
    const error = await rejection(transport.call("terminal.send", { terminal: "t8d", text: "x" }));
    expect(error.kind).toBe("blocked");
    expect(mayHaveHappened(error)).toBe(false);
    expect(error.hint).toContain("--force");
  });

  test("a call that gets no answer times out", async () => {
    const error = await rejection(transport.call("test.silent", {}, { timeoutMs: 300 }));
    expect(error.kind).toBe("timeout");
    expect(mayHaveHappened(error)).toBe(true);
  });

  test("hc ending without an answer is reported with its stderr", async () => {
    const error = await rejection(transport.call("test.die", {}));
    expect(error.kind).toBe("unavailable");
    expect(error.message).toContain("lost the core");
    expect(mayHaveHappened(error)).toBe(true);
  });

  test("a missing hc binary is reported as hc_missing", async () => {
    const missing = new SpawnHcTransport({ bin: join(dir, "no-such-hc") });
    expect((await rejection(missing.call("terminal.list", {}))).kind).toBe("hc_missing");
  });
});

describe("event subscription", () => {
  test("streams the snapshot and notifications until closed", async () => {
    const runtime = new HcRuntime(Topology.fromConfig({}), { transport });
    const events: RuntimeEvent[] = [];
    let finished: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const stream = runtime.events({ labels: { "board.run": "rec1" } }, (event) => {
      events.push(event);
      if (event.type === "finished") finished();
    });
    expect((await stream.ready).seq).toBe(988);
    expect((await stream.ready).epoch.pid).toBe(3695121);
    await done;
    expect(events).toHaveLength(12);
    stream.close();
    expect(await stream.closed).toEqual({});
    const requests = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // The status comes first, on the same connection: the same process.
    expect(requests.map((r: { method: string }) => r.method)).toEqual([
      "server.status",
      "events.subscribe",
    ]);
    expect(requests[1]).toMatchObject({
      method: "events.subscribe",
      params: { labels: { "board.run": "rec1" } },
    });
  });

  test("a snapshot that arrives before the server status waits for it", async () => {
    const seen: unknown[] = [];
    const late = new SpawnHcTransport({
      bin: FAKE_HC,
      env: {
        BUN: process.execPath,
        FAKE_HC_ANSWERS: join(dir, "answers.json"),
        FAKE_HC_EVENTS: EVENTS,
        FAKE_HC_STATUS_LAST: "1",
      },
    });
    const runtime = new HcRuntime(Topology.fromConfig({}), { transport: late });
    const stream = runtime.events({}, (event) => seen.push(event.type));
    expect((await stream.ready).epoch.pid).toBe(3695121);
    expect(seen[0]).toBe("snapshot");
    stream.close();
    await stream.closed;
  });

  test("hc going away ends the stream with an error", async () => {
    const gone = new HcRuntime(Topology.fromConfig({}), {
      transport: new SpawnHcTransport({ bin: Bun.which("true") ?? "/bin/true" }),
    });
    const stream = gone.events({}, () => {});
    const { error } = await stream.closed;
    expect(error?.kind).toBe("unavailable");
    expect((await rejection(stream.ready)).kind).toBe("unavailable");
  });
  test("a missing hc binary ends the stream at once", async () => {
    const missing = new HcRuntime(Topology.fromConfig({}), {
      transport: new SpawnHcTransport({ bin: join(dir, "no-such-hc") }),
    });
    const stream = missing.events({}, () => {});
    expect((await stream.closed).error?.kind).toBe("hc_missing");
    expect((await rejection(stream.ready)).kind).toBe("hc_missing");
  });
});

/** The fake `hc`, made to fail the whole connection (`$FAKE_HC_FAIL`). */
function failing(mode: "exit" | "half" | "garbage"): HcRuntime {
  const transport = new SpawnHcTransport({
    bin: FAKE_HC,
    env: { BUN: process.execPath, FAKE_HC_FAIL: mode, FAKE_HC_EVENTS: EVENTS },
  });
  return new HcRuntime(Topology.fromConfig({}), { transport });
}

/**
 * A transport whose `hc connect` lets `okWrites` writes through, then fails
 * every write at once with EPIPE, as a pipe to an `hc` that has exited does.
 */
class BrokenPipeTransport extends SpawnHcTransport {
  constructor(private readonly okWrites: number) {
    super();
  }

  protected override spawnConnect(): ConnectProcess {
    let left = this.okWrites;
    let stop: () => void = () => {};
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        stop = () => controller.close();
      },
    });
    const proc = {
      stdin: {
        write(data: string) {
          if (left-- <= 0) throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
          return data.length;
        },
        flush() {},
        end() {},
      },
      stdout,
      stderr: new Response("").body,
      kill() {
        stop();
      },
    };
    return proc as unknown as ConnectProcess;
  }
}

describe("hc failing", () => {
  test("hc exiting before it reads or writes anything is unavailable", async () => {
    const runtime = failing("exit");
    expect((await rejection(runtime.machines())).kind).toBe("unavailable");
    const stream = runtime.events({}, () => {});
    expect((await stream.closed).error?.kind).toBe("unavailable");
    expect((await rejection(stream.ready)).kind).toBe("unavailable");
  });

  test("hc exiting halfway through an answer is unavailable", async () => {
    const runtime = failing("half");
    expect((await rejection(runtime.machines())).kind).toBe("unavailable");
    const stream = runtime.events({}, () => {});
    expect((await stream.closed).error?.kind).toBe("unavailable");
    expect((await rejection(stream.ready)).kind).toBe("unavailable");
  });

  test("a write that fails with EPIPE is unavailable, not protocol", async () => {
    // Every write fails: the call's request, the subscription's first line.
    const dead = new BrokenPipeTransport(0);
    const call = await rejection(dead.call("machine.list", {}));
    expect(call.kind).toBe("unavailable");
    expect(call.message).toContain("EPIPE");
    const first = dead.subscribe({}, () => {});
    expect((await first.closed)?.kind).toBe("unavailable");
    expect((await rejection(first.result)).kind).toBe("unavailable");
    // The status goes out, the subscription's request breaks the pipe.
    const second = new HcRuntime(Topology.fromConfig({}), {
      transport: new BrokenPipeTransport(1),
    }).events({}, () => {});
    expect((await second.closed).error?.kind).toBe("unavailable");
    expect((await rejection(second.ready)).kind).toBe("unavailable");
  });

  test("hc that stays open and sends garbage is protocol", async () => {
    const runtime = failing("garbage");
    expect((await rejection(runtime.machines())).kind).toBe("protocol");
    const stream = runtime.events({}, () => {});
    expect((await stream.closed).error?.kind).toBe("protocol");
    expect((await rejection(stream.ready)).kind).toBe("protocol");
  });

  test("a listener that can't read a message ends the stream as protocol", async () => {
    const subscription = transport.subscribe({}, () => {
      throw new Error("not a message I know");
    });
    const error = await subscription.closed;
    expect(error?.kind).toBe("protocol");
    expect(error?.message).toContain("not a message I know");
  });
});

describe("attach", () => {
  test("streams the terminal both ways and detaches on close", async () => {
    const session = transport.attach("server/t7c", { cols: 80, rows: 24, history: 2000 });
    let output = "";
    const decoder = new TextDecoder();
    const seen = (text: string) =>
      new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (output.includes(text)) {
            clearInterval(check);
            resolve();
          }
        }, 10);
      });
    session.onData((data) => {
      output += decoder.decode(data);
    });
    await seen("attached to server/t7c history=2000");
    session.write("hello");
    await seen("echo:hello");
    session.resize(100, 30);
    session.close();
    await session.closed;
    expect(output).toContain("[detached from server/t7c]");
  });
});
