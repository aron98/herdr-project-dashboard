/**
 * The web board's outside address (`web_url`, §13.2): an engine on loopback
 * behind an HTTPS proxy, as `tailscale serve` is. Sign-in, changes and the
 * change feed work from that origin and from the engine's own, and from no
 * other; what a proxy says about the client changes nothing.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseLockHolder } from "../store/lock.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import type { ErrorBody } from "./errors.ts";
import { type HttpsProxy, httpsProxy } from "./https-proxy.test-helpers.ts";
import { ENGINE_ID_HEADER, type EngineServer, startServer } from "./server.ts";
import { requestUrl, SECURE_SESSION_COOKIE, SESSION_COOKIE } from "./session.ts";
import { selfSignedCertificate } from "./tls.test-helpers.ts";

const TOKEN = "test-token-0123456789";
const HOST = "homelab.tailnet.example";
const WEB = `https://${HOST}`;
const PROJECT = { slug: "dash", name: "Dashboard", key_prefix: "DASH", repo: "git@e.com:a/b.git" };
const FORGED = {
  "X-Forwarded-Host": HOST,
  "X-Forwarded-Proto": "https",
  "X-Forwarded-For": "100.64.0.9",
  Forwarded: `host=${HOST};proto=https`,
  "Tailscale-User-Login": "person@example.com",
  "Tailscale-User-Name": "Person",
};

let certDir: string;
let files: { cert: string; key: string };
let dir: string;
let store: Store;
let server: EngineServer;
let proxy: HttpsProxy;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  certDir = await tempDir();
  files = await selfSignedCertificate(certDir);
});
afterAll(() => removeDir(certDir));
beforeEach(async () => {
  dir = await tempDir();
  proxy = await httpsProxy(files, () => server.port);
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  proxy.stop();
  await server.stop();
  await store.close();
  await removeDir(dir);
});

async function start(webUrl?: string): Promise<void> {
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    feed: { wsAuthTimeoutMs: 500 },
    ...(webUrl ? { webUrl } : {}),
  });
}

/** A request through the proxy, sent to `HOST` as a browser on the tailnet sends it. */
function outside(path: string, init: RequestInit = {}, host = HOST): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Host", host);
  return fetch(`https://127.0.0.1:${proxy.port}${path}`, {
    ...init,
    headers,
    tls: { rejectUnauthorized: false },
  });
}

function direct(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(new URL(path, server.url), init);
}

function signIn(send: typeof outside, origin: string, headers: Record<string, string> = {}) {
  return send("/v1/session", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ token: TOKEN }),
  });
}

const cookieOf = (response: Response) =>
  (response.headers.get("set-cookie") ?? "").split(";")[0] as string;

function create(send: typeof outside, cookie: string, origin: string, headers = {}) {
  return send("/v1/projects", {
    method: "POST",
    headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(PROJECT),
  });
}

async function refused(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(((await response.json()) as ErrorBody).error.code).toBe("origin_refused");
}

/** Opens the change feed through the proxy; resolves with its first two messages, or how it ended. */
function feed(headers: Record<string, string>) {
  const ws = new WebSocket(`wss://127.0.0.1:${proxy.port}/v1/events/ws`, {
    headers: { Host: HOST, ...headers },
    tls: { rejectUnauthorized: false },
  } as unknown as string[]);
  sockets.push(ws);
  const messages: string[] = [];
  const opened = new Promise<boolean>((resolve) => {
    ws.onopen = () => resolve(true);
    ws.onerror = () => resolve(false);
    ws.onclose = () => resolve(false);
  });
  ws.onmessage = (event) => messages.push(String(event.data));
  return { ws, messages, opened };
}

async function until(what: () => boolean): Promise<void> {
  const end = Date.now() + 3_000;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

describe("through an HTTPS proxy, with web_url", () => {
  test("a browser signs in, changes something and gets live updates", async () => {
    await start(WEB);
    const response = await signIn(outside, WEB);
    expect(response.status).toBe(200);
    const flags = (response.headers.get("set-cookie") ?? "").split(";").map((p) => p.trim());
    expect(flags[0]).toStartWith(`${SECURE_SESSION_COOKIE}_443=`);
    expect(flags).toContain("Secure");
    expect(flags).toContain("Path=/");
    const cookie = cookieOf(response);
    expect((await outside("/v1/health", { headers: { Cookie: cookie } })).status).toBe(200);

    const live = feed({ Cookie: cookie, Origin: WEB });
    expect(await live.opened).toBe(true);
    live.ws.send("{}");
    await until(() => live.messages.length > 0);
    expect((await create(outside, cookie, WEB)).status).toBe(201);
    await until(() => live.messages.some((m) => m.includes('"dash"')));

    const out = await outside("/v1/session", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: WEB },
    });
    expect(out.status).toBe(204);
    expect(out.headers.getSetCookie()[0]).toContain("Secure");
    expect((await outside("/v1/health", { headers: { Cookie: cookie } })).status).toBe(401);
  });

  test.each([
    "https://evil.example",
    `http://${HOST}`,
    `https://${HOST}:8443`,
    `https://${HOST}.evil.example`,
    "null",
  ])("sign-in, changes and the feed are refused from %s", async (origin) => {
    await start(WEB);
    await refused(await signIn(outside, origin));
    const cookie = cookieOf(await signIn(outside, WEB));
    await refused(await create(outside, cookie, origin));
    expect(await feed({ Cookie: cookie, Origin: origin }).opened).toBe(false);
  });

  test("the engine's own origin works beside it, and each origin only at its own address", async () => {
    await start(WEB);
    const own = server.url.origin;
    const response = await signIn(direct, own);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toStartWith(`${SESSION_COOKIE}_${server.port}=`);
    expect(response.headers.get("set-cookie")).not.toContain("Secure");
    await refused(await signIn(direct, WEB));
    await refused(await signIn(outside, own));
    const cookie = cookieOf(response);
    await refused(await create(direct, cookie, WEB));
    expect((await create(direct, cookie, own)).status).toBe(201);
  });

  test("a port in web_url counts", async () => {
    await start(`${WEB}:8443`);
    const send: typeof outside = (path, init) => outside(path, init, `${HOST}:8443`);
    const response = await signIn(send, `${WEB}:8443`);
    expect(response.status).toBe(200);
    expect(cookieOf(response)).toStartWith(`${SECURE_SESSION_COOKIE}_8443=`);
    await refused(await signIn(outside, WEB));
  });
});

describe("what a proxy says about the client is ignored", () => {
  test("forged headers open neither address to the other's origin, nor sign anyone in", async () => {
    await start(WEB);
    await refused(await signIn(direct, WEB, FORGED));
    const cookie = cookieOf(await signIn(direct, server.url.origin, FORGED));
    expect(cookie).toStartWith(`${SESSION_COOKIE}_`);
    await refused(await create(direct, cookie, WEB, FORGED));
    expect((await direct("/v1/health", { headers: FORGED })).status).toBe(401);
    expect((await outside("/v1/health", { headers: FORGED })).status).toBe(401);
  });

  test("they change nothing on the way in through web_url either", async () => {
    await start(WEB);
    const evil = { ...FORGED, "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http" };
    await refused(await signIn(outside, "https://evil.example", evil));
    const response = await signIn(outside, WEB, evil);
    expect(cookieOf(response)).toStartWith(`${SECURE_SESSION_COOKIE}_443=`);
  });

  test("without web_url, a proxy's address is refused as before, headers or not", async () => {
    await start();
    await refused(await signIn(outside, WEB));
    await refused(await signIn(outside, WEB, FORGED));
    expect((await signIn(direct, server.url.origin)).status).toBe(200);
  });
});

test.each([undefined, WEB])("bearer tokens need no origin, with web_url %p", async (webUrl) => {
  await start(webUrl);
  const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
  const init = { method: "POST", headers, body: JSON.stringify(PROJECT) };
  expect((await direct("/v1/projects", init)).status).toBe(201);
  expect((await outside("/v1/projects/dash", { headers })).status).toBe(200);
});

test("every sign-in answer names the engine, the same at both addresses; nothing else does", async () => {
  await start(WEB);
  const probe = (send: typeof outside, origin: string) =>
    send("/v1/session", { method: "POST", headers: { Origin: origin }, body: "{}" });
  const own = await probe(direct, server.url.origin);
  const web = await probe(outside, WEB);
  const other = await probe(outside, "https://evil.example");
  expect([own.status, web.status, other.status]).toEqual([400, 400, 403]);
  const id = own.headers.get(ENGINE_ID_HEADER);
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(web.headers.get(ENGINE_ID_HEADER)).toBe(id);
  // board setup compares it with the one in the data folder of a machine.
  const lock = await readFile(store.folder.lock, "utf8");
  expect(parseLockHolder(lock)?.id).toBe(id as string);
  expect(other.headers.get(ENGINE_ID_HEADER)).toBe(id);
  expect((await direct("/v1/health")).headers.get(ENGINE_ID_HEADER)).toBeNull();
});

test("requestUrl compares Host as an HTTPS address, whatever port http: would drop", () => {
  const at = (url: string, host: string, web: string) =>
    requestUrl(new Request(url, { headers: { Host: host } }), new URL(web)).href;
  expect(at(`http://${HOST}:443/a?b=1`, `${HOST}:443`, WEB)).toBe(`${WEB}/a?b=1`);
  expect(at(`http://${HOST}/`, HOST.toUpperCase(), WEB)).toBe(`${WEB}/`);
  expect(at(`http://${HOST}/`, HOST, `${WEB}:80`)).toBe(`http://${HOST}/`);
  expect(at(`http://${HOST}/`, `${HOST}:80`, `${WEB}:80`)).toBe(`${WEB}:80/`);
  expect(at(`http://${HOST}//evil.example/x`, HOST, WEB)).toBe(`${WEB}//evil.example/x`);
});
