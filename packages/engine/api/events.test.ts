import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ChangeBatchSchema, type Ticket } from "@herdr-board/core";
import type { ChangeBatch } from "../store/changes.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import type { ErrorBody } from "./errors.ts";
import { DEFAULT_FEED_OPTIONS, WS_CLOSE_POLICY } from "./events.ts";
import { type EngineServer, startServer } from "./server.ts";

const TOKEN = "test-token-0123456789";
const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';
const auth = { Authorization: `Bearer ${TOKEN}` };
const TICKET: Ticket = {
  key: "DASH-1",
  type: "task",
  title: "First",
  status: "backlog",
  created: "2026-11-30T10:00:00Z",
  updated: "2026-11-30T10:00:00Z",
  body: "",
};

let dir: string;
let store: Store;
let server: EngineServer;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash"), { recursive: true });
  await writeFile(join(dir, "projects/dash/project.toml"), PROJECT);
  store = await Store.open({ dataDir: dir });
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    feed: { pollTimeoutMs: 300, wsAuthTimeoutMs: 200 },
  });
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await server.stop();
  await store.close();
  await removeDir(dir);
});

function poll(since?: string, headers: Record<string, string> = auth): Promise<Response> {
  const url = new URL("/v1/events", server.url);
  if (since !== undefined) url.searchParams.set("since", since);
  return fetch(url, { headers });
}

async function pollBatch(since?: string): Promise<ChangeBatch> {
  const response = await poll(since);
  expect(response.status).toBe(200);
  return (await response.json()) as ChangeBatch;
}

/** Waits until `check` holds, checking every few milliseconds. */
async function until(check: () => boolean): Promise<void> {
  while (!check()) await Bun.sleep(5);
}

const keys = (batch: ChangeBatch) =>
  batch.changes.map(
    (c) => `${c.kind}:${"project" in c ? c.project : ""}/${c.kind === "ticket" ? c.key : ""}`,
  );

test("the defaults follow the spec: 20 s long poll, 5 s to send the token", () => {
  expect(DEFAULT_FEED_OPTIONS).toEqual({ pollTimeoutMs: 20_000, wsAuthTimeoutMs: 5_000 });
});

describe("GET /v1/events (long poll)", () => {
  test("needs the token", async () => {
    expect((await poll(undefined, {})).status).toBe(401);
    expect((await poll(undefined, { Authorization: "Bearer nope" })).status).toBe(401);
  });

  test("without since, answers at once with the current cursor", async () => {
    await store.writeTicket("dash", TICKET, "human");
    const batch = await pollBatch();
    expect(batch).toEqual({ cursor: store.changes.cursor(), changes: [], reset: false });
  });

  test("answers at once with the changes after the cursor", async () => {
    const { cursor } = await pollBatch();
    await store.writeTicket("dash", TICKET, "human");
    const batch = await pollBatch(cursor);
    expect(keys(batch)).toEqual(["ticket:dash/DASH-1"]);
    expect(ChangeBatchSchema.parse(batch)).toEqual(batch); // what the contract says
    expect(batch.cursor).not.toBe(cursor);
    expect(batch.reset).toBe(false);
  });

  test("a change wakes a waiting poll", async () => {
    // A poll that can't time out during the test, so only the change can end
    // it: with the short timeout, a slow write let the poll answer empty first.
    await server.stop();
    server = startServer({
      store,
      humanToken: TOKEN,
      bind: "127.0.0.1:0",
      feed: { pollTimeoutMs: 60_000, wsAuthTimeoutMs: 200 },
    });
    const { cursor } = await pollBatch();
    const waiting = pollBatch(cursor);
    await until(() => store.changes.listenerCount === 1);
    await store.writeTicket("dash", TICKET, "human");
    // At once: timed from the end of the write, whose own time (slow under
    // load) says nothing about the wake-up, and far below the poll's timeout.
    const written = performance.now();
    const batch = await waiting;
    expect(performance.now() - written).toBeLessThan(1_000);
    expect(keys(batch)).toEqual(["ticket:dash/DASH-1"]);
  });

  test("answers with no changes when none happen before the timeout", async () => {
    const { cursor } = await pollBatch();
    const started = performance.now();
    const batch = await pollBatch(cursor);
    expect(performance.now() - started).toBeGreaterThanOrEqual(250);
    expect(batch).toEqual({ cursor, changes: [], reset: false });
  });

  test("a cursor from an earlier start asks for a reset", async () => {
    const batch = await pollBatch("000000000000.3");
    expect(batch.reset).toBe(true);
    expect(batch.cursor).toBe(store.changes.cursor());
  });

  test("a malformed cursor is a 400", async () => {
    const response = await poll("not-a-cursor");
    expect(response.status).toBe(400);
    expect(((await response.json()) as ErrorBody).error.code).toBe("invalid_cursor");
  });

  test("a closed poll stops waiting", async () => {
    const { cursor } = await pollBatch();
    const abort = new AbortController();
    const url = new URL(`/v1/events?since=${cursor}`, server.url);
    const request = fetch(url, { headers: auth, signal: abort.signal }).catch(() => undefined);
    await until(() => store.changes.listenerCount === 1);
    abort.abort();
    await request;
    await until(() => store.changes.listenerCount === 0);
  });
});

describe("GET /v1/events/ws (WebSocket)", () => {
  /** Opens a socket and collects what it receives. */
  async function connect() {
    const url = new URL("/v1/events/ws", server.url);
    url.protocol = "ws:";
    const ws = new WebSocket(url);
    sockets.push(ws);
    const messages: ChangeBatch[] = [];
    const waiters: (() => void)[] = [];
    ws.addEventListener("message", (event) => {
      messages.push(JSON.parse(String(event.data)) as ChangeBatch);
      for (const wake of waiters.splice(0)) wake();
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
    );
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("the socket failed")), { once: true });
    });
    /** Resolves with the `n`th message (from 1), waiting for it if need be. */
    async function message(n: number): Promise<ChangeBatch> {
      while (messages.length < n) await new Promise<void>((resolve) => waiters.push(resolve));
      return messages[n - 1] as ChangeBatch;
    }
    return { ws, messages, message, closed };
  }

  test("after the token, pushes changes as they happen", async () => {
    const client = await connect();
    client.ws.send(JSON.stringify({ token: TOKEN }));
    const hello = await client.message(1);
    expect(hello).toEqual({ cursor: store.changes.cursor(), changes: [], reset: false });

    await store.writeTicket("dash", TICKET, "human");
    const pushed = await client.message(2);
    expect(keys(pushed)).toEqual(["ticket:dash/DASH-1"]);
    expect(pushed.cursor).toBe(store.changes.cursor());

    await store.writeTicket("dash", { ...TICKET, key: "DASH-2" }, "human");
    expect(keys(await client.message(3))).toEqual(["ticket:dash/DASH-2"]);
  });

  test("resumes from a cursor sent with the token", async () => {
    const start = store.changes.cursor();
    await store.writeTicket("dash", TICKET, "human");
    const client = await connect();
    client.ws.send(JSON.stringify({ token: TOKEN, since: start }));
    expect(keys(await client.message(1))).toEqual(["ticket:dash/DASH-1"]);
  });

  test.each([
    ["an extra field", { token: TOKEN, client: "board-pulse" }],
    ["since: null", { token: TOKEN, since: null }],
    ['since: ""', { token: TOKEN, since: "" }],
  ])("accepts a first message with %s, starting from now (D51)", async (_, first) => {
    await store.writeTicket("dash", TICKET, "human");
    const client = await connect();
    client.ws.send(JSON.stringify(first));
    expect(await client.message(1)).toEqual({
      cursor: store.changes.cursor(),
      changes: [],
      reset: false,
    });
    await store.writeTicket("dash", { ...TICKET, key: "DASH-2" }, "human");
    expect(keys(await client.message(2))).toEqual(["ticket:dash/DASH-2"]);
  });

  test("pushes the same content as the long poll", async () => {
    const { cursor } = await pollBatch();
    const client = await connect();
    client.ws.send(JSON.stringify({ token: TOKEN }));
    await client.message(1);
    await store.writeTicket("dash", TICKET, "human");
    expect((await client.message(2)).changes).toEqual((await pollBatch(cursor)).changes);
  });

  test("a wrong token closes the socket", async () => {
    const client = await connect();
    client.ws.send(JSON.stringify({ token: `${TOKEN}x` }));
    const closed = await client.closed;
    expect(closed.code).toBe(WS_CLOSE_POLICY);
    expect(closed.reason).toContain("token");
    expect(client.messages).toEqual([]);
    expect(store.changes.listenerCount).toBe(0);
  });

  test.each([
    ["not JSON", "hello"],
    ["no token", JSON.stringify({ since: "x" })],
    ["a token that isn't a string", JSON.stringify({ token: 1 })],
    ["an array", JSON.stringify([TOKEN])],
  ])("a first message with %s closes the socket", async (_, first) => {
    const client = await connect();
    client.ws.send(first);
    expect((await client.closed).code).toBe(WS_CLOSE_POLICY);
    expect(client.messages).toEqual([]);
  });

  test("a malformed cursor closes the socket", async () => {
    const client = await connect();
    client.ws.send(JSON.stringify({ token: TOKEN, since: "nope" }));
    expect((await client.closed).code).toBe(WS_CLOSE_POLICY);
  });

  test("a missing token closes the socket after the timeout", async () => {
    const client = await connect();
    const started = performance.now();
    const closed = await client.closed;
    expect(closed.code).toBe(WS_CLOSE_POLICY);
    expect(performance.now() - started).toBeGreaterThanOrEqual(150);
    expect(client.messages).toEqual([]);
  });

  test("an authenticated socket stays open past the timeout", async () => {
    const client = await connect();
    client.ws.send(JSON.stringify({ token: TOKEN }));
    await client.message(1);
    await Bun.sleep(300);
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("closing the socket stops its subscription", async () => {
    const client = await connect();
    client.ws.send(JSON.stringify({ token: TOKEN }));
    await client.message(1);
    expect(store.changes.listenerCount).toBe(1);
    client.ws.close();
    await client.closed;
    await until(() => store.changes.listenerCount === 0);
  });

  test("a plain GET without an upgrade is 426 with the token, 401 without", async () => {
    const url = new URL("/v1/events/ws", server.url);
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: auth });
    expect(response.status).toBe(426);
    expect(((await response.json()) as ErrorBody).error.code).toBe("upgrade_required");
  });
});
