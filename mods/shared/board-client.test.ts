import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARD_CONTRACT,
  CLIENT_CONFIG_DEFAULTS,
  ClientConfigSchema,
  type Health,
} from "@herdr-board/core";
import { type EngineContract, type EngineServer, Store, startServer } from "@herdr-board/engine";
import {
  BoardApiError,
  BoardClient,
  BoardConfigError,
  type ClientIo,
  contractSkewOf,
  expandHome,
  type FeedSocket,
  mismatchSkew,
  parseBatch,
  parseClientToml,
  Resource,
  readClientConfig,
  skewMessage,
} from "./board-client.js";

const HOME = "/home/ada";

/** File reads from a map; paths not in it are absent. */
function filesIo(files: Record<string, string>, overrides: Partial<ClientIo> = {}): ClientIo {
  return {
    readTextFile: async (path) => files[path] ?? null,
    home: () => HOME,
    fetch: () => Promise.reject(new Error("no network in this test")),
    connectWebSocket: () => Promise.reject(new Error("no network in this test")),
    ...overrides,
  };
}

describe("parseClientToml", () => {
  test("reads basic and literal strings, comments and blank lines", () => {
    const text = [
      "\uFEFF# where the engine is",
      'url = "http://127.0.0.1:7317"  # loopback',
      "",
      "token_file = '~/.config/herdr-board/token'",
    ].join("\r\n");
    expect(parseClientToml(text)).toEqual({
      url: "http://127.0.0.1:7317",
      token_file: "~/.config/herdr-board/token",
    });
  });

  test("decodes escapes in basic strings", () => {
    expect(parseClientToml('a = "x\\"y\\\\z\\u00e9\\t"')).toEqual({ a: 'x"y\\zé\t' });
  });

  test("names the line it can't read", () => {
    expect(() => parseClientToml('url = "a"\nurl = http')).toThrow(/line 2/);
    expect(() => parseClientToml('url = "a"\nurl = "b"')).toThrow(/set twice/);
    expect(() => parseClientToml('a = "\\q"')).toThrow(BoardConfigError);
    expect(() => parseClientToml("[section]")).toThrow(/line 1/);
  });
});

test("expandHome", () => {
  expect(expandHome("~", HOME)).toBe(HOME);
  expect(expandHome("~/x/y", `${HOME}/`)).toBe(`${HOME}/x/y`);
  expect(expandHome("/etc/x", HOME)).toBe("/etc/x");
  expect(expandHome("~other/x", HOME)).toBe("~other/x");
});

describe("readClientConfig", () => {
  const toml = `${HOME}/.config/herdr-board/client.toml`;
  const token = `${HOME}/.config/herdr-board/token`;

  test("without client.toml, uses the defaults (§12.4)", async () => {
    const io = filesIo({ [token]: "secret\n" });
    expect(await readClientConfig(io, CLIENT_CONFIG_DEFAULTS)).toEqual({
      url: "http://127.0.0.1:7317",
      token: "secret",
    });
  });

  test("follows client.toml", async () => {
    const io = filesIo({
      [toml]: 'url = "https://homelab:7317/"\ntoken_file = "~/t"\n',
      [`${HOME}/t`]: "other",
    });
    expect(await readClientConfig(io, CLIENT_CONFIG_DEFAULTS)).toEqual({
      url: "https://homelab:7317",
      token: "other",
    });
  });

  test("reads another client.toml when asked", async () => {
    const io = filesIo({ "/tmp/c.toml": 'url = "http://server:1"', [token]: "t" });
    expect((await readClientConfig(io, CLIENT_CONFIG_DEFAULTS, "/tmp/c.toml")).url).toBe(
      "http://server:1",
    );
  });

  test("says what's wrong", async () => {
    const check = (files: Record<string, string>, message: RegExp) =>
      expect(readClientConfig(filesIo(files), CLIENT_CONFIG_DEFAULTS)).rejects.toThrow(message);
    await check({}, /no token at \/home\/ada\/.config\/herdr-board\/token/);
    await check({ [token]: " \n" }, /is empty/);
    await check({ [toml]: 'port = "1"', [token]: "t" }, /unknown setting port/);
    await check({ [toml]: 'url = "ftp://homelab"', [token]: "t" }, /url must be/);
    await check({ [toml]: 'url = "http://homelab/v1"', [token]: "t" }, /url must be/);
    const failing = filesIo({}, { readTextFile: () => Promise.reject(new Error("denied")) });
    await expect(readClientConfig(failing, CLIENT_CONFIG_DEFAULTS)).rejects.toThrow(
      /can't read client.toml .*denied/,
    );
  });
});

test("readClientConfig accepts the URLs the contract's ClientConfigSchema does", async () => {
  const token = `${HOME}/.config/herdr-board/token`;
  const toml = `${HOME}/.config/herdr-board/client.toml`;
  const urls = [
    "http://127.0.0.1:7317",
    "https://homelab:7317/",
    "http://server",
    "http://homelab/v1",
    "ftp://homelab",
    "http://",
    "http://a b:1",
    "http://homelab:1?x=1",
  ];
  for (const url of urls) {
    const io = filesIo({ [toml]: `url = "${url}"`, [token]: "t" });
    const read = await readClientConfig(io, CLIENT_CONFIG_DEFAULTS).then(
      () => true,
      () => false,
    );
    expect([url, read]).toEqual([url, ClientConfigSchema.safeParse({ url }).success]);
  }
});

describe("BoardClient when the WebSocket keeps closing", () => {
  const batch = (cursor: string) => JSON.stringify({ cursor, changes: [], reset: false });

  test("says disconnected at once and waits before reconnecting", async () => {
    let connects = 0;
    /** The status each time the view is told to redraw. */
    const seen: string[] = [];
    const sleeps: number[] = [];
    const io = filesIo(
      { [`${HOME}/.config/herdr-board/token`]: "t" },
      {
        // Each socket delivers one batch, then closes: a crash loop.
        connectWebSocket: async () => {
          connects++;
          let reads = 0;
          return {
            read: async () => {
              if (reads++ === 0) return batch(`c${connects}`);
              throw new Error("closed");
            },
            write: async () => {},
            close: async () => {},
          };
        },
      },
    );
    const c = new BoardClient(io, { defaults: CLIENT_CONFIG_DEFAULTS, reconnectMs: 50 });
    const running = c.run({
      sleep: async (ms) => {
        sleeps.push(ms);
        if (connects >= 3) await c.stop();
      },
      notify: () => seen.push(c.state.status),
    });
    await running;
    expect(connects).toBe(3);
    expect(sleeps).toEqual([50, 50, 50]);
    expect(seen).toEqual([
      "live",
      "live",
      "disconnected",
      "live",
      "live",
      "disconnected",
      "live",
      "live",
      "disconnected",
    ]);
    expect(c.state.status).toBe("stopped");
  });
});

test("parseBatch accepts batches and their JSON, nothing else", () => {
  const batch = { cursor: "c", changes: [], reset: false };
  expect(parseBatch(batch)).toEqual(batch);
  expect(parseBatch(JSON.stringify(batch))).toEqual(batch);
  expect(() => parseBatch("nope")).toThrow(BoardApiError);
  expect(() => parseBatch({ cursor: "c", changes: [] })).toThrow(/isn't a batch/);
});

// ── Against a real engine ─────────────────────────────────────────────────────

const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';
const TOKEN = "test-token";

/** Bun's WebSocket as the app's `websocket` module: `read()` waits for the next message. */
function connectWebSocket(url: string): Promise<FeedSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: string[] = [];
    const waiting: { resolve: (m: string) => void; reject: (e: Error) => void }[] = [];
    let closed = false;
    ws.onmessage = (event) => {
      const waiter = waiting.shift();
      if (waiter) waiter.resolve(String(event.data));
      else queue.push(String(event.data));
    };
    ws.onclose = () => {
      closed = true;
      for (const waiter of waiting.splice(0)) waiter.reject(new Error("closed"));
      reject(new Error("closed"));
    };
    ws.onopen = () =>
      resolve({
        read: () => {
          const next = queue.shift();
          if (next !== undefined) return Promise.resolve(next);
          if (closed) return Promise.reject(new Error("closed"));
          return new Promise((res, rej) => waiting.push({ resolve: res, reject: rej }));
        },
        write: async (data) => ws.send(data),
        close: async () => ws.close(),
      });
  });
}

let dir: string;
let store: Store;
let server: EngineServer;
let client: BoardClient | undefined;
let running: Promise<void> | undefined;

async function startEngine(port = 0, token = TOKEN, contract?: EngineContract) {
  store = await Store.open({ dataDir: dir });
  server = startServer({
    store,
    humanToken: token,
    bind: `127.0.0.1:${port}`,
    feed: { pollTimeoutMs: 200, wsAuthTimeoutMs: 200 },
    ...(contract ? { contract } : {}),
  });
}

async function stopEngine() {
  await server.stop();
  await store.close();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "herdr-board-client-"));
  await mkdir(join(dir, "data/projects/dash"), { recursive: true });
  await writeFile(join(dir, "data/projects/dash/project.toml"), PROJECT);
  dir = join(dir, "data");
  await startEngine();
  await writeFile(join(dir, "..", "token"), TOKEN);
  await writeClientToml(server.url.origin);
});

afterEach(async () => {
  await client?.stop();
  await running;
  client = undefined;
  running = undefined;
  await stopEngine();
  await rm(join(dir, ".."), { recursive: true, force: true });
});

async function writeClientToml(url: string) {
  await writeFile(join(dir, "..", "client.toml"), `url = "${url}"\ntoken_file = "~/token"\n`);
}

/** The app's side, on this machine's files, `fetch` and WebSocket. */
function realIo(overrides: Partial<ClientIo> = {}): ClientIo {
  return {
    readTextFile: async (path) => {
      const file = Bun.file(path);
      return (await file.exists()) ? file.text() : null;
    },
    home: () => join(dir, ".."),
    fetch: (url, options) => fetch(url, options),
    connectWebSocket,
    ...overrides,
  };
}

function start(io: ClientIo = realIo()) {
  client = new BoardClient(io, {
    defaults: { ...CLIENT_CONFIG_DEFAULTS, path: "~/client.toml" },
    backoffMs: [20],
    wsRetryAfterPolls: 3,
    mismatchCheckMs: 20,
  });
  const notified = { count: 0 };
  return { client, notified };
}

function run(c: BoardClient, notified: { count: number }) {
  running = c.run({ sleep: (ms) => Bun.sleep(ms), notify: () => notified.count++ });
}

async function until(condition: () => boolean, what: string, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

const ticketChange = (key: string) => ({ kind: "ticket" as const, project: "dash", key });

describe("BoardClient against the engine", () => {
  test("follows the WebSocket, loads resources and reloads them on changes", async () => {
    const { client: c, notified } = start();
    const health = c.resource<Health>("/v1/health");
    let loads = 0;
    const other = c.resource("/v1/health", {
      affects: (change) => {
        if (change.kind === "ticket" && change.key === "DASH-2") return true;
        loads++;
        return false;
      },
    });
    run(c, notified);
    await until(() => health.data !== undefined && other.data !== undefined, "the first load");
    expect(c.state).toMatchObject({ status: "live", transport: "websocket", error: null });
    expect(c.state.url).toBe(server.url.origin);
    expect(health.data?.status).toBe("ok");
    expect(notified.count).toBeGreaterThan(0);

    const loadedAt = health.loadedAt;
    const otherAt = other.loadedAt;
    await Bun.sleep(2);
    store.changes.record(ticketChange("DASH-1"));
    await until(() => health.loadedAt !== loadedAt, "a reload");
    expect(c.state.recentChanges).toMatchObject([{ key: "DASH-1" }]);
    expect(other.loadedAt).toBe(otherAt); // its filter said no
    expect(loads).toBe(1);

    store.changes.record(ticketChange("DASH-2"));
    await until(() => other.loadedAt !== otherAt, "the filtered reload");
    expect(c.state.recentChanges).toMatchObject([{ key: "DASH-1" }, { key: "DASH-2" }]);
  });

  test("an inbox change reloads what follows every change, as the inbox and pulse do", async () => {
    const { client: c, notified } = start();
    // The inbox list, its toasts and the pulse follow every change; the
    // board follows its own project, which an inbox write doesn't name.
    const inbox = c.resource("/v1/inbox");
    const board = c.resource("/v1/health", { affects: (change) => "project" in change });
    run(c, notified);
    await until(() => inbox.data !== undefined && board.data !== undefined, "the first load");
    const inboxAt = inbox.loadedAt;
    const boardAt = board.loadedAt;
    await Bun.sleep(2);
    store.changes.record({ kind: "inbox" });
    await until(() => inbox.loadedAt !== inboxAt, "the inbox reload");
    expect(c.state.recentChanges).toMatchObject([{ kind: "inbox" }]);
    expect(board.loadedAt).toBe(boardAt);
  });

  test("falls back to the long poll when the WebSocket isn't available", async () => {
    let attempts = 0;
    const io = realIo({
      connectWebSocket: () => {
        attempts++;
        return Promise.reject(new Error("refused"));
      },
    });
    const { client: c, notified } = start(io);
    const health = c.resource<Health>("/v1/health");
    run(c, notified);
    await until(() => health.data !== undefined, "the first load");
    expect(c.state).toMatchObject({ status: "live", transport: "poll" });

    store.changes.record(ticketChange("DASH-3"));
    await until(() => c.state.recentChanges.length === 1, "the change");
    expect(c.state.recentChanges[0]).toMatchObject({ kind: "ticket", key: "DASH-3" });
    // It tries the WebSocket again now and then.
    await until(() => attempts >= 2, "another WebSocket attempt");
  });

  test("reports a refused token, then reads the token file again", async () => {
    await writeFile(join(dir, "..", "token"), "wrong");
    const { client: c, notified } = start();
    run(c, notified);
    await until(() => c.state.status === "unauthorized", "the refusal");
    expect(c.state.error).toMatch(/token/);
    await writeFile(join(dir, "..", "token"), TOKEN);
    await until(() => c.state.status === "live", "going live");
  });

  test("reports a missing setup, then picks it up", async () => {
    await rm(join(dir, "..", "token"));
    const { client: c, notified } = start();
    run(c, notified);
    await until(() => c.state.status === "unconfigured", "unconfigured");
    expect(c.state.error).toMatch(/no token/);
    await writeFile(join(dir, "..", "token"), TOKEN);
    await until(() => c.state.status === "live", "going live");
  });

  test("goes offline when the engine stops and reloads everything after it restarts", async () => {
    const { client: c, notified } = start();
    const health = c.resource<Health>("/v1/health");
    run(c, notified);
    await until(() => health.data !== undefined, "the first load");
    const firstStart = health.data?.started_at;
    const port = server.port;

    await stopEngine();
    await until(() => c.state.status === "offline", "offline");
    expect(c.state.error).toMatch(/can't reach/);

    await Bun.sleep(5);
    await startEngine(port);
    // A new engine: the old cursor gets `reset`, so everything reloads.
    await until(
      () => c.state.status === "live" && health.data?.started_at !== firstStart,
      "the reload after the restart",
    );
  });

  test("request() turns error answers into BoardApiErrors", async () => {
    const { client: c } = start();
    const error = await c.get("/v1/nope").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BoardApiError);
    expect(error).toMatchObject({ status: 404, code: "not_found" });
  });

  test("stop() ends run()", async () => {
    const { client: c, notified } = start();
    run(c, notified);
    await until(() => c.state.status === "live", "going live");
    await c.stop();
    await running;
    expect(c.state).toMatchObject({ status: "stopped", transport: null });
  });
});

describe("Resource", () => {
  /** A client whose GETs answer when the test says so. */
  function deferredClient() {
    const pending: {
      path: string;
      answer: (value: unknown) => void;
      fail: (e: unknown) => void;
    }[] = [];
    const client = {
      get: (path: string) =>
        new Promise((answer, fail) => {
          pending.push({ path, answer, fail });
        }),
    } as unknown as BoardClient;
    return { client, pending };
  }

  test("without a path it requests nothing", async () => {
    const { client, pending } = deferredClient();
    const r = new Resource(client, null, () => true);
    await r.reload();
    expect(pending).toHaveLength(0);
    expect(r).toMatchObject({ data: undefined, error: null, loading: false });
  });

  test("drops the answer of a path it has moved away from", async () => {
    const { client, pending } = deferredClient();
    const r = new Resource(client, "/v1/projects/a/board", () => true);
    const old = r.reload();
    r.moveTo("/v1/projects/b/board");
    const current = r.reload();
    expect(pending.map((p) => p.path)).toEqual(["/v1/projects/a/board", "/v1/projects/b/board"]);
    pending[1]?.answer({ project: "b" });
    await current;
    pending[0]?.answer({ project: "a" });
    await old;
    expect(r.data).toEqual({ project: "b" });
    expect(r.loading).toBe(false);
  });

  test("drops the failure of a path it has moved away from", async () => {
    const { client, pending } = deferredClient();
    const r = new Resource(client, "/v1/projects/a/board", () => true);
    const old = r.reload();
    r.moveTo(null);
    pending[0]?.fail(new BoardApiError(404, "not_found", "no such project"));
    await old;
    expect(r).toMatchObject({ data: undefined, error: null, loading: false });
  });

  test("moving forgets the old data", () => {
    const r = new Resource({} as BoardClient, "/a", () => true);
    r.data = { old: true };
    r.moveTo("/b");
    expect(r.data).toBeUndefined();
    expect(r.path).toBe("/b");
  });
});

describe("BoardClient and the version contract (§4.6)", () => {
  /** An engine that serves only contracts newer than the mods'. */
  const newer: EngineContract = {
    version: "99.0.0",
    contract: BOARD_CONTRACT + 2,
    min_contract: BOARD_CONTRACT + 1,
  };

  test("names its contract on every request and in the WebSocket's first message", async () => {
    const headers: (string | undefined)[] = [];
    const hellos: string[] = [];
    const io = realIo({
      fetch: (url, options) => {
        headers.push(options?.headers?.["Board-Contract"]);
        return fetch(url, options);
      },
      connectWebSocket: async (url) => {
        const socket = await connectWebSocket(url);
        return {
          ...socket,
          write: async (data) => {
            hellos.push(data);
            await socket.write(data);
          },
        };
      },
    });
    const { client: c, notified } = start(io);
    const health = c.resource<Health>("/v1/health");
    run(c, notified);
    await until(() => health.data !== undefined, "the first load");
    expect(headers.length).toBeGreaterThan(0);
    expect(new Set(headers)).toEqual(new Set([String(BOARD_CONTRACT)]));
    expect(JSON.parse(hellos[0] as string)).toMatchObject({ contract: BOARD_CONTRACT });
  });

  test("an engine of another contract: stops calling it, says what to run, goes on once it matches", async () => {
    const port = server.port;
    await stopEngine();
    await startEngine(port, TOKEN, newer);
    const paths: string[] = [];
    const io = realIo({
      fetch: (url, options) => {
        paths.push(new URL(url).pathname);
        return fetch(url, options);
      },
    });
    const { client: c, notified } = start(io);
    const tickets = c.resource("/v1/projects/dash/tickets");
    run(c, notified);
    await until(() => c.state.status === "mismatched", "the mismatch");
    expect(c.state.skew).toEqual({
      side: "mods_old",
      version: "99.0.0",
      contract: BOARD_CONTRACT + 2,
      min_contract: BOARD_CONTRACT + 1,
      mods_contract: BOARD_CONTRACT,
    });
    expect(c.state.error).toBe(
      "the board mods are too old for the engine (99.0.0); run board mods install from a checkout of v99.0.0",
    );
    expect(tickets.data).toBeUndefined();
    // From then on it only reads /v1/health.
    const seen = paths.length;
    await until(() => paths.length >= seen + 2, "more checks");
    expect(new Set(paths.slice(seen))).toEqual(new Set(["/v1/health"]));
    // A view's own calls don't reach the engine either.
    const before = paths.length;
    const refused = await c.get("/v1/projects/dash/pulse").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(BoardApiError);
    expect(refused).toMatchObject({ status: 409, code: "contract_mismatch" });
    expect(paths.slice(before)).not.toContain("/v1/projects/dash/pulse");

    // The engine is replaced by one that serves the mods' contract.
    await stopEngine();
    await startEngine(port);
    await until(() => c.state.status === "live" && tickets.data !== undefined, "going live");
    expect(c.state.skew).toBeNull();
  });

  test("which side is older, from /v1/health or a refusal", () => {
    expect(contractSkewOf({ version: "0.12.0" })).toBeNull(); // before the contract: 1
    expect(
      contractSkewOf({ version: "0.1.0", contract: BOARD_CONTRACT - 1, min_contract: 0 }),
    ).toMatchObject({ side: "engine_old", version: "0.1.0" });
    const refusal = new BoardApiError(409, "contract_mismatch", "…", {
      client_contract: BOARD_CONTRACT,
      contract: BOARD_CONTRACT + 1,
      min_contract: BOARD_CONTRACT + 1,
      version: "9.0.0",
    });
    expect(mismatchSkew(refusal)).toMatchObject({ side: "mods_old", version: "9.0.0" });
    expect(mismatchSkew(new BoardApiError(409, "conflict", "…"))).toBeNull();
    expect(
      skewMessage({
        side: "engine_old",
        version: "0.1.0",
        contract: 0,
        min_contract: 0,
        mods_contract: BOARD_CONTRACT,
      }),
    ).toBe(
      "the engine (0.1.0) is older than the board mods; update it: board engine update (from M13.3; until then, start a newer board-engine)",
    );
  });
});
