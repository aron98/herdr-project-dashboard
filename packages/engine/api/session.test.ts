/**
 * Web sessions and token rotation (§13.2): sign-in and sign-out, the cookie's
 * flags, origin checks for changing requests and WebSocket upgrades, and
 * `POST /v1/token/rotate` ending every session.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Run } from "@herdr-board/core";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { ATTACH_CLOSE } from "./attach.ts";
import type { ErrorBody } from "./errors.ts";
import { WS_CLOSE_POLICY } from "./events.ts";
import { Router } from "./router.ts";
import { createHandler, type EngineServer, type ServerOptions, startServer } from "./server.ts";
import {
  HumanAuth,
  SECURE_SESSION_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  sessionCookie,
  sessionCookieName,
} from "./session.ts";

const TOKEN = "test-token-0123456789";
const RUN_TOKEN = "run-token-0123456789";
const EVIL = "http://evil.example";
const PROJECT = { slug: "dash", name: "Dashboard", key_prefix: "DASH", repo: "git@e.com:a/b.git" };

let dir: string;
let store: Store | undefined;
let server: EngineServer | undefined;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await server?.stop();
  server = undefined;
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

/** Starts a server whose token can be rotated, with sessions kept in `dir`. */
async function start(options: Partial<ServerOptions> = {}): Promise<EngineServer> {
  await writeFile(join(dir, "token"), `${TOKEN}\n`, { mode: 0o600 });
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  const humanToken = await HumanAuth.open({
    token: TOKEN,
    tokenFile: join(dir, "token"),
    sessionsFile: join(dir, "sessions.json"),
  });
  server = startServer({
    store,
    humanToken,
    bind: "127.0.0.1:0",
    feed: { wsAuthTimeoutMs: 500 },
    ...options,
  });
  return server;
}

function origin(): string {
  if (!server) throw new Error("start the server first");
  return server.url.origin;
}

/** The session cookie's name on the running server: `board_session_<port>`. */
function cookieName(): string {
  if (!server) throw new Error("start the server first");
  return sessionCookieName(server.url);
}

function call(path: string, init: RequestInit = {}): Promise<Response> {
  if (!server) throw new Error("start the server first");
  return fetch(new URL(path, server.url), init);
}

/** Signs in from the engine's own origin; resolves with the `Cookie` header to send. */
async function signIn(): Promise<string> {
  const response = await call("/v1/session", {
    method: "POST",
    headers: { Origin: origin(), "Content-Type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie") ?? "";
  return cookie.split(";")[0] as string;
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as ErrorBody).error.code;
}

describe("POST /v1/session (sign-in)", () => {
  test("the human token from the engine's own origin starts a session with a strict cookie", async () => {
    await start();
    const response = await call("/v1/session", {
      method: "POST",
      headers: { Origin: origin(), "Content-Type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { expires_at: string };
    expect(Date.parse(body.expires_at) - Date.now()).toBeGreaterThan(SESSION_TTL_MS - 60_000);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toStartWith(`${SESSION_COOKIE}_${server?.port}=`);
    const flags = cookie.split(";").map((part) => part.trim());
    expect(flags).toContain("HttpOnly");
    expect(flags).toContain("SameSite=Strict");
    expect(flags).toContain("Path=/");
    expect(flags).toContain(`Max-Age=${SESSION_TTL_MS / 1000}`);
    expect(flags).not.toContain("Secure"); // plain HTTP on loopback
    // The cookie isn't the token, and the token isn't echoed back.
    expect(cookie).not.toContain(TOKEN);
  });

  test("requests with the cookie are treated like the human token", async () => {
    await start();
    const cookie = await signIn();
    const read = await call("/v1/health", { headers: { Cookie: cookie } });
    expect(read.status).toBe(200);
    const write = await call("/v1/projects", {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin(), "Content-Type": "application/json" },
      body: JSON.stringify(PROJECT),
    });
    expect(write.status).toBe(201);
  });

  test.each([
    ["without Origin", {}],
    ["from another origin", { Origin: EVIL }],
    ["from another port on the same host", { Origin: "http://127.0.0.1:1" }],
    ["from the opaque origin", { Origin: "null" }],
  ])("is refused %s", async (_, headers: Record<string, string>) => {
    await start();
    const response = await call("/v1/session", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("origin_refused");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  test("another token, a run token included, is a 401 and sets no cookie", async () => {
    await start();
    for (const token of [`${TOKEN}x`, RUN_TOKEN]) {
      const response = await call("/v1/session", {
        method: "POST",
        headers: { Origin: origin(), "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
  });

  test("a body without a token is a 400", async () => {
    await start();
    for (const body of ["{}", '{"token": 1}', "nope"]) {
      const response = await call("/v1/session", {
        method: "POST",
        headers: { Origin: origin(), "Content-Type": "application/json" },
        body,
      });
      expect(response.status).toBe(400);
    }
  });

  test("an unknown or ended session cookie is a 401", async () => {
    await start();
    const port = server?.port;
    for (const cookie of [`${cookieName()}=forged`, `${SECURE_SESSION_COOKIE}_${port}=forged`]) {
      const response = await call("/v1/health", { headers: { Cookie: cookie } });
      expect(response.status).toBe(401);
    }
  });
});

describe("origin checks for changing requests", () => {
  test.each([
    ["from another origin", { Origin: EVIL }],
    [
      "from another port on the same host (same site, other origin)",
      { Origin: "http://127.0.0.1:1" },
    ],
    ["without Origin", {}],
  ])(
    "a changing request with the cookie is refused %s",
    async (_, headers: Record<string, string>) => {
      await start();
      const cookie = await signIn();
      for (const [method, path, body] of [
        ["POST", "/v1/projects", PROJECT],
        ["PATCH", "/v1/projects/dash", { name: "x" }],
        ["DELETE", "/v1/session", undefined],
        ["POST", "/v1/inbox/n_1/dismiss", {}],
      ] as const) {
        const response = await call(path, {
          method,
          headers: { ...headers, Cookie: cookie, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect(response.status).toBe(403);
        expect(await errorCode(response)).toBe("origin_refused");
      }
      expect(store?.project("dash")).toBeUndefined();
      // The session still works after the refused requests.
      expect((await call("/v1/health", { headers: { Cookie: cookie } })).status).toBe(200);
    },
  );

  test("reads with the cookie need no Origin", async () => {
    await start();
    const cookie = await signIn();
    const response = await call("/v1/pulse", { headers: { Cookie: cookie, Origin: EVIL } });
    expect(response.status).toBe(200);
  });

  test("bearer requests are not affected: the CLI and the mods send no Origin", async () => {
    await start();
    const response = await call("/v1/projects", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(PROJECT),
    });
    expect(response.status).toBe(201);
  });
});

describe("DELETE /v1/session (sign-out)", () => {
  test("ends the session and removes the cookie", async () => {
    await start();
    const cookie = await signIn();
    const response = await call("/v1/session", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: origin() },
    });
    expect(response.status).toBe(204);
    const cleared = response.headers.getSetCookie();
    expect(cleared[0]).toStartWith(`${cookieName()}=;`);
    expect(cleared[0]).toContain("Max-Age=0");
    // The name it had before it ended in the port goes too.
    expect(cleared[1]).toStartWith(`${SESSION_COOKIE}=;`);
    expect(cleared[1]).toContain("Max-Age=0");
    expect((await call("/v1/health", { headers: { Cookie: cookie } })).status).toBe(401);
  });

  test("ends only that session", async () => {
    await start();
    const one = await signIn();
    const two = await signIn();
    await call("/v1/session", { method: "DELETE", headers: { Cookie: one, Origin: origin() } });
    expect((await call("/v1/health", { headers: { Cookie: one } })).status).toBe(401);
    expect((await call("/v1/health", { headers: { Cookie: two } })).status).toBe(200);
  });

  test("needs a session or token, like every other request", async () => {
    await start();
    expect(
      (await call("/v1/session", { method: "DELETE", headers: { Origin: origin() } })).status,
    ).toBe(401);
  });

  test("GET /v1/session is not an endpoint, and needs a token to learn that", async () => {
    await start();
    expect((await call("/v1/session")).status).toBe(401);
    const response = await call("/v1/session", { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(405);
  });
});

/** Opens a WebSocket with headers (Bun's client allows them) and collects what it receives. */
function openSocket(path: string, headers: Record<string, string>) {
  const url = new URL(path, server?.url);
  url.protocol = "ws:";
  const ws = new WebSocket(url, { headers } as unknown as string[]);
  sockets.push(ws);
  const messages: string[] = [];
  ws.addEventListener("message", (event) => messages.push(String(event.data)));
  const opened = new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true), { once: true });
    ws.addEventListener("error", () => resolve(false), { once: true });
    ws.addEventListener("close", () => resolve(false), { once: true });
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
  );
  const message = async (): Promise<string> => {
    while (messages.length === 0) await Bun.sleep(5);
    return messages[0] as string;
  };
  return { ws, opened, closed, message };
}

/** A raw upgrade request, to see the status of a refused one. */
function upgrade(path: string, headers: Record<string, string>): Promise<Response> {
  return call(path, {
    headers: {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      ...headers,
    },
  });
}

describe("WebSocket upgrades", () => {
  test.each([
    ["the change feed", "/v1/events/ws"],
    ["attach", "/v1/runs/r_1/attach"],
  ])("an upgrade to %s with the cookie from another origin is refused", async (_, path) => {
    await start();
    const cookie = await signIn();
    for (const headers of [{ Cookie: cookie, Origin: EVIL }, { Cookie: cookie }]) {
      const response = await upgrade(path, headers);
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("origin_refused");
      expect(await openSocket(path, headers).opened).toBe(false);
    }
  });

  test("an upgrade with a forged cookie from another origin is refused too", async () => {
    await start();
    const response = await upgrade("/v1/events/ws", {
      Cookie: `${cookieName()}=forged`,
      Origin: EVIL,
    });
    expect(response.status).toBe(403);
  });

  test("the change feed with the cookie from the engine's own origin needs no token", async () => {
    await start();
    const cookie = await signIn();
    const socket = openSocket("/v1/events/ws", { Cookie: cookie, Origin: origin() });
    expect(await socket.opened).toBe(true);
    socket.ws.send(JSON.stringify({}));
    expect(JSON.parse(await socket.message())).toMatchObject({ changes: [], reset: false });
  });

  test("attach with the cookie from the engine's own origin needs no token", async () => {
    await start();
    const cookie = await signIn();
    const socket = openSocket("/v1/runs/r_none/attach", { Cookie: cookie, Origin: origin() });
    expect(await socket.opened).toBe(true);
    socket.ws.send(JSON.stringify({ cols: 80, rows: 24 }));
    // Past authentication: the run is what's missing.
    expect((await socket.closed).code).toBe(ATTACH_CLOSE.unknownRun);
  });

  test("without a cookie, sockets still authenticate with the token, from any origin", async () => {
    await start();
    const socket = openSocket("/v1/events/ws", { Origin: EVIL });
    expect(await socket.opened).toBe(true);
    socket.ws.send(JSON.stringify({ token: TOKEN }));
    expect(JSON.parse(await socket.message())).toMatchObject({ reset: false });
  });

  test("a socket with an ended session must send the token", async () => {
    await start();
    const socket = openSocket("/v1/events/ws", {
      Cookie: `${cookieName()}=forged`,
      Origin: origin(),
    });
    expect(await socket.opened).toBe(true);
    socket.ws.send(JSON.stringify({}));
    expect((await socket.closed).code).toBe(WS_CLOSE_POLICY);
  });

  test("signing out closes the session's sockets", async () => {
    await start();
    const cookie = await signIn();
    const socket = openSocket("/v1/events/ws", { Cookie: cookie, Origin: origin() });
    expect(await socket.opened).toBe(true);
    socket.ws.send("{}");
    await socket.message();
    await call("/v1/session", { method: "DELETE", headers: { Cookie: cookie, Origin: origin() } });
    expect(await socket.closed).toEqual({ code: WS_CLOSE_POLICY, reason: "signed out" });
  });

  test("a session that expires closes its open sockets", async () => {
    let now = Date.now();
    // Sessions follow a clock the test moves.
    await start({
      humanToken: new HumanAuth({ token: TOKEN, now: () => new Date(now) }),
      sessionCheckMs: 20,
    });
    const cookie = await signIn();
    const feed = openSocket("/v1/events/ws", { Cookie: cookie, Origin: origin() });
    expect(await feed.opened).toBe(true);
    feed.ws.send("{}");
    await feed.message();
    const bearer = openSocket("/v1/events/ws", {});
    expect(await bearer.opened).toBe(true);
    bearer.ws.send(JSON.stringify({ token: TOKEN }));
    await bearer.message();

    now += SESSION_TTL_MS + 1;
    expect(await feed.closed).toEqual({ code: WS_CLOSE_POLICY, reason: "the session expired" });
    // A socket with the token itself stays.
    await Bun.sleep(60);
    expect(bearer.ws.readyState).toBe(WebSocket.OPEN);
  });
});

describe("POST /v1/token/rotate", () => {
  test("replaces the token in the token file and ends every session and socket", async () => {
    await start();
    const cookie = await signIn();
    const feed = openSocket("/v1/events/ws", {});
    expect(await feed.opened).toBe(true);
    feed.ws.send(JSON.stringify({ token: TOKEN }));
    await feed.message();

    const response = await call("/v1/token/rotate", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { token } = (await response.json()) as { token: string };
    expect(token).not.toBe(TOKEN);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(await readFile(join(dir, "token"), "utf8")).toBe(`${token}\n`);
    expect((await stat(join(dir, "token"))).mode & 0o777).toBe(0o600);
    const bearer = (t: string) => call("/v1/health", { headers: { Authorization: `Bearer ${t}` } });
    expect((await bearer(TOKEN)).status).toBe(401);
    expect((await bearer(token)).status).toBe(200);
    expect((await call("/v1/health", { headers: { Cookie: cookie } })).status).toBe(401);
    expect(await feed.closed).toEqual({
      code: WS_CLOSE_POLICY,
      reason: "the human token was rotated",
    });
  });

  test("the web board's session can't rotate the token: it would be handed the new one", async () => {
    await start();
    const cookie = await signIn();
    const response = await call("/v1/token/rotate", {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin() },
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("token_required");
    expect(await readFile(join(dir, "token"), "utf8")).toBe(`${TOKEN}\n`);
  });

  test("without a token file the engine can't rotate (503)", async () => {
    store = await Store.open({ dataDir: join(dir, "data"), watch: false });
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0" });
    const response = await call("/v1/token/rotate", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(503);
  });
});

test("a run token can't sign out or rotate", async () => {
  const run = { id: "r_1", kind: "implement", project: "dash", ticket: "DASH-1" } as Run;
  const handle = createHandler(
    new Router(),
    TOKEN,
    () => {},
    (t) => (t === RUN_TOKEN ? run : undefined),
  );
  for (const [method, path] of [
    ["DELETE", "/v1/session"],
    ["POST", "/v1/token/rotate"],
  ] as const) {
    const response = await handle(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: { Authorization: `Bearer ${RUN_TOKEN}` },
      }),
    );
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("run_token_refused");
  }
});

describe("HumanAuth", () => {
  test("sessions last 30 days", async () => {
    let now = new Date("2026-12-01T00:00:00Z");
    const auth = new HumanAuth({ token: TOKEN, now: () => now });
    const session = await auth.signIn(TOKEN);
    if (!session) throw new Error("no session");
    expect(session.expiresAt.getTime() - now.getTime()).toBe(SESSION_TTL_MS);
    now = new Date(now.getTime() + SESSION_TTL_MS - 1);
    expect(auth.session(session.cookie)).toBeString();
    now = new Date(now.getTime() + 1);
    expect(auth.session(session.cookie)).toBeUndefined();
  });

  test("sessions are kept across restarts, by a key that isn't the cookie, in a 0600 file", async () => {
    const options = { token: TOKEN, sessionsFile: join(dir, "sessions.json") };
    const first = await HumanAuth.open(options);
    const session = await first.signIn(TOKEN);
    if (!session) throw new Error("no session");
    const text = await readFile(options.sessionsFile, "utf8");
    expect(text).not.toContain(session.cookie);
    expect(text).not.toContain(TOKEN);
    expect((await stat(options.sessionsFile)).mode & 0o777).toBe(0o600);

    const second = await HumanAuth.open(options);
    expect(second.session(session.cookie)).toBeString();
    // A token replaced by hand while the engine was stopped ends them.
    const replaced = await HumanAuth.open({ ...options, token: "another-token-0123456789" });
    expect(replaced.session(session.cookie)).toBeUndefined();
  });

  test("a signed-out session stays ended after a restart", async () => {
    const options = { token: TOKEN, sessionsFile: join(dir, "sessions.json") };
    const first = await HumanAuth.open(options);
    const session = await first.signIn(TOKEN);
    if (!session) throw new Error("no session");
    await first.signOut(first.session(session.cookie) as string);
    expect((await HumanAuth.open(options)).session(session.cookie)).toBeUndefined();
  });

  test("an unreadable sessions file means no sessions, not a failed start", async () => {
    const sessionsFile = join(dir, "sessions.json");
    await writeFile(sessionsFile, "not json");
    const auth = await HumanAuth.open({ token: TOKEN, sessionsFile });
    expect(auth.session("anything")).toBeUndefined();
  });

  test("a failed write of the token file keeps the old token and sessions", async () => {
    const auth = new HumanAuth({ token: TOKEN, tokenFile: join(dir, "missing", "token") });
    const session = await auth.signIn(TOKEN);
    if (!session) throw new Error("no session");
    await expect(auth.rotate()).rejects.toThrow();
    expect(auth.isHumanToken(TOKEN)).toBe(true);
    expect(auth.session(session.cookie)).toBeString();
  });
});

test("the cookie is read by its exact name", () => {
  const plain = new URL("http://127.0.0.1:7317/");
  const secure = new URL("https://homelab.example:7317/");
  const request = (cookie: string) =>
    new Request("http://127.0.0.1/", { headers: { Cookie: cookie } });
  const name = `${SESSION_COOKIE}_7317`;
  expect(sessionCookie(request(`a=1; ${name}=v; b=2`), plain)).toBe("v");
  expect(sessionCookie(request(`x${name}=v`), plain)).toBeUndefined();
  expect(sessionCookie(request(`${name}=`), plain)).toBeUndefined();
  expect(sessionCookie(request(`${SESSION_COOKIE}=v`), plain)).toBeUndefined();
  // Over HTTPS only the __Host- cookie counts, which only a secure page could set.
  expect(sessionCookie(request(`${name}=v`), secure)).toBeUndefined();
  expect(sessionCookie(request(`${SECURE_SESSION_COOKIE}_7317=v`), secure)).toBe("v");
});

test("the cookie's name ends in the port, so engines on one host keep their own", () => {
  // Browsers keep cookies by host, whatever the port.
  expect(sessionCookieName(new URL("http://127.0.0.1:7317/"))).toBe("board_session_7317");
  expect(sessionCookieName(new URL("http://127.0.0.1:7318/"))).toBe("board_session_7318");
  expect(sessionCookieName(new URL("http://homelab/"))).toBe("board_session_80");
  expect(sessionCookieName(new URL("https://homelab/"))).toBe("__Host-board_session_443");
  expect(sessionCookieName(new URL("https://homelab:7317/"))).toBe("__Host-board_session_7317");
});

test("two engines on one host don't sign each other out", async () => {
  const first = await start();
  const firstCookie = await signIn();
  const secondStore = await Store.open({ dataDir: join(dir, "data-2"), watch: false });
  const second = startServer({ store: secondStore, humanToken: TOKEN, bind: "127.0.0.1:0" });
  try {
    const signedIn = await fetch(new URL("/v1/session", second.url), {
      method: "POST",
      headers: { Origin: second.url.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    });
    const secondCookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] as string;
    expect(secondCookie.split("=")[0]).not.toBe(firstCookie.split("=")[0]);
    // The browser sends both cookies to both engines; each finds its own.
    const both = `${firstCookie}; ${secondCookie}`;
    const health = (url: URL) => fetch(new URL("/v1/health", url), { headers: { Cookie: both } });
    expect((await health(first.url)).status).toBe(200);
    expect((await health(second.url)).status).toBe(200);
  } finally {
    await second.stop();
    await secondStore.close();
  }
});

describe("over HTTPS", () => {
  let tlsDir: string;
  let cert: string;
  let key: string;

  beforeAll(async () => {
    tlsDir = await tempDir();
    cert = join(tlsDir, "cert.pem");
    key = join(tlsDir, "key.pem");
    // A throwaway self-signed certificate; no private key is kept in the repository.
    const openssl = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stderr: "pipe" },
    );
    if (openssl.exitCode !== 0) throw new Error(`openssl: ${openssl.stderr.toString()}`);
  });
  afterAll(async () => {
    await removeDir(tlsDir);
  });

  test("the cookie is Secure and __Host- prefixed", async () => {
    const s = await start({ tls: { cert, key } });
    expect(s.url.protocol).toBe("https:");
    const insecure = { tls: { rejectUnauthorized: false } };
    const response = await fetch(new URL("/v1/session", s.url), {
      method: "POST",
      headers: { Origin: s.url.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
      ...insecure,
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toStartWith(`${SECURE_SESSION_COOKIE}_${s.port}=`);
    expect(cookie.split(";").map((p) => p.trim())).toContain("Secure");
    const health = await fetch(new URL("/v1/health", s.url), {
      headers: { Cookie: cookie.split(";")[0] as string },
      ...insecure,
    });
    expect(health.status).toBe(200);
  });
});
