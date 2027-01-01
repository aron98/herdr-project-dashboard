/**
 * `GET /v1/runs/:id/attach` (§7.10): the person attaches with the human
 * token, gets the history and then the live terminal, types and resizes;
 * run tokens can never attach; every session is logged.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AttachReadySchema, inputChunks, type Run, WS_MAX_MESSAGE } from "@herdr-board/core";
import type { ServerWebSocket } from "bun";
import { FakeRuntime, type FakeTerminal } from "../../../test/fake-runtime/runtime.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import {
  ATTACH_CLOSE,
  type AttachLogEntry,
  type AttachSocket,
  attachWebSocket,
  describeEntry,
  fileAttachLogger,
  newAttachSocket,
} from "./attach.ts";
import { WS_CLOSE_POLICY, WS_CLOSE_TOO_BIG } from "./events.ts";
import { type EngineServer, startServer } from "./server.ts";
import { HumanAuth } from "./session.ts";

const TOKEN = "human-token-0123456789";
const RUN_TOKEN = "run-token-0123456789abcdef";

let dir: string;
let store: Store;
let runtime: FakeRuntime;
let terminal: FakeTerminal;
let server: EngineServer;
let log: AttachLogEntry[];
const sockets: WebSocket[] = [];

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "self",
    terminal: terminal.address,
    worktree: "/home/dev/wt/DASH-1",
    branch: "board/DASH-1",
    state: "working",
    started_at: "2026-12-01T11:00:00Z",
    ended_at: null,
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n',
  );
  store = await Store.open({ dataDir: dir, watch: false });
  runtime = new FakeRuntime();
  const info = await runtime.start("self", ["claude"], { labels: { "board.run": "r_1" } });
  terminal = runtime.terminal(info.address);
  terminal.print("line one\nline two");
  await store.writeRun(run("r_1"), { token: RUN_TOKEN });
  await store.writeRun(run("r_starting", { terminal: null, state: "starting" }));
  log = [];
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    runtime,
    feed: { wsAuthTimeoutMs: 200 },
    attachLog: (entry) => log.push(entry),
  });
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await server.stop();
  await store.close();
  await removeDir(dir);
});

/** A client of the attach socket, collecting what it receives. */
function connect(runId: string) {
  const url = new URL(`/v1/runs/${runId}/attach`, server.url);
  url.protocol = "ws:";
  const ws = new WebSocket(url.href);
  ws.binaryType = "arraybuffer";
  sockets.push(ws);
  const texts: string[] = [];
  const binary: string[] = [];
  const decoder = new TextDecoder();
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") texts.push(event.data);
    else binary.push(decoder.decode(event.data as ArrayBuffer));
  });
  const opened = new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()));
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })),
  );
  return { ws, texts, binary, opened, closed, output: () => binary.join("") };
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe("the human token", () => {
  test("is told a chat run's chat, for the way back to it", async () => {
    const at = "2026-12-01T10:00:00Z";
    const id = "c_0123456789ab";
    await store.chats.create({ id, project: "dash", title: "Plans", created: at, updated: at }, []);
    await store.writeRun(run("r_chat", { kind: "chat", ticket: null, chat: id }));
    const client = connect("r_chat");
    await client.opened;
    client.ws.send(JSON.stringify({ token: TOKEN }));
    await until(() => client.texts.length === 1);
    expect(JSON.parse(client.texts[0] as string)).toMatchObject({
      ticket: null,
      project: "dash",
      chat: { id, title: "Plans" },
    });
  });

  test("gets the history, then the live terminal, and can type and resize", async () => {
    const client = connect("r_1");
    await client.opened;
    client.ws.send(JSON.stringify({ token: TOKEN, cols: 120, rows: 40 }));
    await until(() => client.texts.length === 1 && client.output().includes("line two"));
    expect(AttachReadySchema.parse(JSON.parse(client.texts[0] as string))).toEqual({
      type: "attached",
      run: "r_1",
      ticket: "DASH-1",
      project: "dash",
      chat: null,
      terminal: terminal.address,
      history: 2000,
    });
    expect(client.output()).toBe("line one\r\nline two\r\n");
    expect(runtime.calls.filter((c) => c.op === "read" || c.op === "attach")).toEqual([
      {
        op: "attach",
        terminal: terminal.address,
        options: { cols: 120, rows: 40, history: 0 },
      },
      { op: "read", terminal: terminal.address, lines: 2000 },
    ]);

    terminal.print("live!");
    await until(() => client.output().endsWith("live!"));

    client.ws.send(new TextEncoder().encode("yes\r"));
    client.ws.send(JSON.stringify({ type: "input", data: "more" }));
    client.ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
    await until(() => terminal.typed.length === 2 && terminal.resizes.length === 1);
    expect(terminal.typed).toEqual(["yes\r", "more"]);
    expect(terminal.resizes).toEqual([{ cols: 100, rows: 30 }]);
  });

  test("a paste comes in messages of up to 4 KiB; a larger one closes the socket (§13.2)", async () => {
    const client = connect("r_1");
    await client.opened;
    client.ws.send(JSON.stringify({ token: TOKEN }));
    await until(() => client.texts.length === 1);
    const paste = "p".repeat(10_000);
    for (const chunk of inputChunks(new TextEncoder().encode(paste))) client.ws.send(chunk);
    await until(() => terminal.typed.join("").length === paste.length);
    expect(terminal.typed.join("")).toBe(paste);
    expect(terminal.typed.length).toBe(3);

    client.ws.send(new TextEncoder().encode("q".repeat(WS_MAX_MESSAGE + 1)));
    expect((await client.closed).code).toBe(WS_CLOSE_TOO_BIG);
    await until(() => log.length === 2);
    expect(log[1]).toMatchObject({ event: "detach", reason: "message too big" });
  });

  test("is closed with 1000 when the terminal ends, and the session is logged", async () => {
    const client = connect("r_1");
    await client.opened;
    client.ws.send(JSON.stringify({ token: TOKEN }));
    await until(() => client.texts.length === 1);
    expect(runtime.calls.find((c) => c.op === "attach")).toMatchObject({
      options: { cols: 80, rows: 24 },
    });
    terminal.exit(0);
    expect(await client.closed).toEqual({ code: 1000, reason: "the terminal ended" });
    await until(() => log.length === 2);
    const [attach, detach] = log;
    expect(attach).toMatchObject({
      event: "attach",
      run: "r_1",
      ticket: "DASH-1",
      terminal: terminal.address,
      client: "127.0.0.1",
    });
    expect(detach).toMatchObject({
      event: "detach",
      run: "r_1",
      reason: "the terminal ended",
      session: (attach as { session: string }).session,
    });
    expect((detach as { duration_ms: number }).duration_ms).toBeGreaterThanOrEqual(0);
  });

  test("output written while the history is read isn't lost", async () => {
    const read = runtime.read.bind(runtime);
    runtime.read = async (address, lines) => {
      const result = await read(address, lines);
      terminal.print("meanwhile");
      return result;
    };
    const client = connect("r_1");
    await client.opened;
    client.ws.send(JSON.stringify({ token: TOKEN }));
    await until(() => client.output().includes("meanwhile"));
    expect(client.output()).toBe("line one\r\nline two\r\nmeanwhile");
  });

  test("a client that leaves detaches; the terminal keeps running", async () => {
    const client = connect("r_1");
    await client.opened;
    client.ws.send(JSON.stringify({ token: TOKEN }));
    await until(() => client.texts.length === 1);
    client.ws.close();
    await until(() => log.some((e) => e.event === "detach"));
    expect(log.at(-1)).toMatchObject({ event: "detach", reason: "the client detached" });
    expect(terminal.live).toBe(true);
    expect(terminal.detachers.size).toBe(0);
  });

  test("an unknown run, or one without a terminal, is refused", async () => {
    const unknown = connect("r_nope");
    await unknown.opened;
    unknown.ws.send(JSON.stringify({ token: TOKEN }));
    expect(await unknown.closed).toEqual({
      code: ATTACH_CLOSE.unknownRun,
      reason: "unknown run: r_nope",
    });
    const starting = connect("r_starting");
    await starting.opened;
    starting.ws.send(JSON.stringify({ token: TOKEN }));
    expect((await starting.closed).code).toBe(ATTACH_CLOSE.noTerminal);
  });

  test("a finished terminal is refused", async () => {
    terminal.exit(0);
    const client = connect("r_1");
    await client.opened;
    client.ws.send(JSON.stringify({ token: TOKEN }));
    const closed = await client.closed;
    expect(closed.code).toBe(ATTACH_CLOSE.noTerminal);
    expect(closed.reason).toContain("can't attach");
  });
});

describe("run tokens can't attach (§7.10)", () => {
  test("a run token, even the run's own, is refused and the refusal logged", async () => {
    const client = connect("r_1");
    await client.opened;
    client.ws.send(JSON.stringify({ token: RUN_TOKEN }));
    expect(await client.closed).toEqual({
      code: WS_CLOSE_POLICY,
      reason: "a run token can't attach; attaching needs the human token",
    });
    expect(client.binary).toEqual([]);
    expect(runtime.calls.some((c) => c.op === "attach" || c.op === "read")).toBe(false);
    expect(log).toEqual([
      expect.objectContaining({
        event: "refused",
        run: "r_1",
        reason: "a run token can't attach; attaching needs the human token",
      }),
    ]);
  });

  test("a wrong token, a bad first message or none at all is refused", async () => {
    const wrong = connect("r_1");
    await wrong.opened;
    wrong.ws.send(JSON.stringify({ token: "nope" }));
    expect(await wrong.closed).toEqual({ code: WS_CLOSE_POLICY, reason: "the token is not valid" });

    const bad = connect("r_1");
    await bad.opened;
    bad.ws.send("hello");
    expect((await bad.closed).code).toBe(WS_CLOSE_POLICY);

    const silent = connect("r_1");
    expect(await silent.closed).toEqual({
      code: WS_CLOSE_POLICY,
      reason: "no token arrived in time",
    });
    expect(runtime.calls.some((c) => c.op === "attach")).toBe(false);
  });

  test("a first message over 4 KiB is refused before the token is looked at", async () => {
    const client = connect("r_1");
    await client.opened;
    client.ws.send(JSON.stringify({ token: TOKEN, pad: "x".repeat(5000) }));
    // The server's own limit closes it: Bun never buffers more than 4 KiB for it.
    expect((await client.closed).code).toBe(WS_CLOSE_TOO_BIG);
    expect(runtime.calls.some((c) => c.op === "attach" || c.op === "read")).toBe(false);
    await until(() => log.length === 1);
    expect(log).toEqual([expect.objectContaining({ event: "refused", reason: "message too big" })]);
  });

  test("plain HTTP: a run token gets 403, the human token 426", async () => {
    const url = new URL("/v1/runs/r_1/attach", server.url);
    const asRun = await fetch(url, { headers: { Authorization: `Bearer ${RUN_TOKEN}` } });
    expect(asRun.status).toBe(403);
    expect(((await asRun.json()) as { error: { code: string } }).error.code).toBe(
      "run_token_refused",
    );
    const asHuman = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(asHuman.status).toBe(426);
  });
});

test("the file logger appends to runtime/attach.jsonl with mode 0600", async () => {
  const logger = fileAttachLogger(dir, false);
  logger({
    event: "refused",
    at: "2026-12-01T12:00:00.000Z",
    run: "r_1",
    client: "127.0.0.1",
    user_agent: null,
    reason: "the token is not valid",
  });
  logger({
    event: "refused",
    at: "2026-12-01T12:00:01.000Z",
    run: "r_1",
    client: "127.0.0.1",
    user_agent: null,
    reason: "the token is not valid",
  });
  const path = join(dir, "runtime/attach.jsonl");
  await until(() => {
    try {
      return readFileSync(path, "utf8").split("\n").length === 3;
    } catch {
      return false;
    }
  });
  const lines = (await readFile(path, "utf8")).trim().split("\n");
  expect(lines.map((l) => JSON.parse(l).at)).toEqual([
    "2026-12-01T12:00:00.000Z",
    "2026-12-01T12:00:01.000Z",
  ]);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});

describe("refused attaches are logged at a limited rate", () => {
  /** A stand-in for Bun's socket: the handlers only use `data` and `close`. */
  function fakeSocket(runId: string) {
    const closes: { code: number; reason: string }[] = [];
    const ws = {
      data: newAttachSocket(runId, new Request("http://localhost/"), "198.51.100.7"),
      close: (code: number, reason: string) => closes.push({ code, reason }),
    };
    return { ws: ws as unknown as ServerWebSocket<AttachSocket>, closes };
  }

  test("over the limit they are counted, and the count goes with the next one logged", () => {
    let clock = Date.parse("2026-12-01T12:00:00Z");
    const entries: AttachLogEntry[] = [];
    const handler = attachWebSocket({
      store,
      humanToken: new HumanAuth({ token: TOKEN }),
      authTimeoutMs: 1000,
      log: (entry) => entries.push(entry),
      now: () => new Date(clock),
      refusedLogLimit: { count: 2, windowMs: 60_000 },
    });
    const tryOnce = () => {
      const { ws, closes } = fakeSocket("r_1");
      handler.message?.(ws, JSON.stringify({ token: "nope" }));
      return closes;
    };
    for (let i = 0; i < 5; i++) {
      // Every one is refused, logged or not.
      expect(tryOnce()).toEqual([{ code: WS_CLOSE_POLICY, reason: "the token is not valid" }]);
    }
    expect(entries).toHaveLength(2);
    clock += 60_000;
    tryOnce();
    expect(entries).toHaveLength(3);
    expect(entries[2]).toMatchObject({ event: "refused", suppressed: 3 });
    expect(entries[1]).not.toHaveProperty("suppressed");
  });
});

test("a refused attach's run id and reason are printed escaped", () => {
  const line = describeEntry({
    event: "refused",
    at: "2026-12-01T12:00:00.000Z",
    run: "r_\u001b]0;pwned\u0007",
    client: "127.0.0.1",
    user_agent: null,
    reason: "unknown run: r_\u001b[2J",
  });
  expect(line).not.toContain("\u001b");
  expect(line).not.toContain("\u0007");
  expect(line).toBe(
    '127.0.0.1 refused for run "r_\\u001b]0;pwned\\u0007": "unknown run: r_\\u001b[2J"',
  );
});

test("the file logger moves a full attach.jsonl to attach.jsonl.1", async () => {
  const logger = fileAttachLogger(dir, false, 400);
  const entry = (i: number): AttachLogEntry => ({
    event: "refused",
    at: `2026-12-01T12:00:0${i}.000Z`,
    run: "r_1",
    client: "127.0.0.1",
    user_agent: null,
    reason: "the token is not valid",
  });
  for (let i = 0; i < 5; i++) logger(entry(i));
  const path = join(dir, "runtime/attach.jsonl");
  const read = (p: string) => {
    try {
      return readFileSync(p, "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  await until(() => read(path).some((l) => l.includes("12:00:04")));
  for (const p of [path, `${path}.1`]) {
    expect((await stat(p)).size).toBeLessThanOrEqual(400);
    expect((await stat(p)).mode & 0o777).toBe(0o600);
  }
  // Only the newest entries are kept: the one before the last move is in attach.jsonl.1.
  expect(read(`${path}.1`).length).toBeGreaterThan(0);
});
