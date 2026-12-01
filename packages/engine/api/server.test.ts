import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiErrorBodySchema, HealthSchema } from "@herdr-board/core";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { BindError } from "./bind.ts";
import { ApiError, type ErrorBody, json } from "./errors.ts";
import { ENGINE_VERSION, type Health } from "./health.ts";
import { Router } from "./router.ts";
import {
  createHandler,
  type EngineServer,
  type ServerOptions,
  serverErrorHook,
  startServer,
} from "./server.ts";
import { TlsError } from "./tls.ts";

const TOKEN = "test-token-0123456789";
const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';

let dir: string;
let store: Store;
let server: EngineServer | undefined;

beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  await store?.close();
  await removeDir(dir);
});

async function put(path: string, text: string): Promise<void> {
  await mkdir(join(dir, path, ".."), { recursive: true });
  await writeFile(join(dir, path), text);
}

async function start(): Promise<EngineServer> {
  store = await Store.open({ dataDir: dir });
  server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0" });
  return server;
}

function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  if (!server) throw new Error("start the server first");
  return fetch(new URL(path, server.url), { headers });
}

const auth = { Authorization: `Bearer ${TOKEN}` };

describe("authentication", () => {
  test("a request without a token gets 401 in the error format", async () => {
    await start();
    const response = await get("/v1/health");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toStartWith("Bearer");
    const body = (await response.json()) as ErrorBody;
    expect(ApiErrorBodySchema.parse(body)).toEqual(body);
    expect(body.error.code).toBe("unauthorized");
    expect(body.error.message).toBeString();
  });

  test.each([
    ["a wrong token", `Bearer ${TOKEN}x`],
    ["a token prefix", `Bearer ${TOKEN.slice(0, -1)}`],
    ["an empty bearer", "Bearer "],
    ["another scheme", `Basic ${TOKEN}`],
    ["the bare token", TOKEN],
  ])("a request with %s gets 401", async (_, header) => {
    await start();
    const response = await get("/v1/health", { Authorization: header });
    expect(response.status).toBe(401);
    expect(((await response.json()) as ErrorBody).error.code).toBe("unauthorized");
  });

  test("unknown endpoints need the token too, so they don't reveal what exists", async () => {
    await start();
    expect((await get("/v1/nothing")).status).toBe(401);
    expect((await get("/v1/nothing", auth)).status).toBe(404);
  });

  test("the token isn't taken from the URL", async () => {
    await start();
    expect((await get(`/v1/health?token=${TOKEN}`)).status).toBe(401);
  });

  test("the scheme is case-insensitive", async () => {
    await start();
    expect((await get("/v1/health", { Authorization: `bearer ${TOKEN}` })).status).toBe(200);
  });
});

describe("GET /v1/health", () => {
  test("reports status and version with a valid token", async () => {
    await start();
    const response = await get("/v1/health", auth);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const health = (await response.json()) as Health;
    expect(HealthSchema.parse(health)).toEqual(health);
    expect(health.status).toBe("ok");
    expect(health.version).toBe(ENGINE_VERSION);
    expect(Date.parse(health.started_at)).not.toBeNaN();
    expect(health.problems).toEqual({ invalid_files: [], unreachable_nodes: [] });
    expect(health.node_reachability).toBe("unknown");
  });

  test("reports invalid files from the store", async () => {
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/dash/tickets/DASH-1.md", "---\nkey: DASH-1\n---\nno title\n");
    await put("projects/broken/project.toml", "name = \n");
    await start();
    const health = (await (await get("/v1/health", auth)).json()) as Health;
    expect(HealthSchema.parse(health)).toEqual(health);
    expect(health.status).toBe("degraded");
    const paths = health.problems.invalid_files.map((p) => p.path);
    expect(paths).toContain("projects/dash/tickets/DASH-1.md");
    expect(paths).toContain("projects/broken/project.toml");
    expect(health.problems.invalid_files).toEqual([...store.problems()]);
    for (const problem of health.problems.invalid_files) expect(problem.message).toBeString();
  });
});

test("GET /v1/health reports problems in the global workflow against that file", async () => {
  await put("projects/dash/project.toml", PROJECT);
  const globalPath = join(dir, "global-workflow.toml");
  store = await Store.open({
    dataDir: dir,
    globalWorkflow: "states = [\n",
    globalWorkflowPath: globalPath,
  });
  server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0" });
  const health = (await (await get("/v1/health", auth)).json()) as Health;
  expect(health.status).toBe("degraded");
  const global = health.problems.invalid_files.filter((p) => p.path === globalPath);
  expect(global).toHaveLength(1);
  expect(global[0]?.message).toContain("invalid TOML");
  expect(health.problems.invalid_files.map((p) => p.path)).not.toContain(
    "projects/dash/project.toml",
  );
});

describe("routing and errors", () => {
  test("paths outside /v1 are 404 (the web board comes later)", async () => {
    await start();
    const response = await get("/", auth);
    expect(response.status).toBe(404);
    expect(((await response.json()) as ErrorBody).error.code).toBe("not_found");
  });

  test("a wrong method is 405 with Allow", async () => {
    await start();
    const response = await fetch(new URL("/v1/health", server?.url), {
      method: "POST",
      headers: auth,
    });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
    expect(((await response.json()) as ErrorBody).error.code).toBe("method_not_allowed");
  });

  test("HEAD is answered like GET", async () => {
    await start();
    const response = await fetch(new URL("/v1/health", server?.url), {
      method: "HEAD",
      headers: auth,
    });
    expect(response.status).toBe(200);
  });

  function handlerFor(router: Router, errors: unknown[] = []) {
    return createHandler(router, TOKEN, (error) => errors.push(error));
  }
  const request = (path: string) => new Request(`http://127.0.0.1${path}`, { headers: auth });

  test("handlers' API errors keep their status, code and details", async () => {
    const router = new Router().get("/v1/fail", () => {
      throw new ApiError(409, "guard_failed", "deps are not done", { guard: "deps_done" });
    });
    const response = await handlerFor(router)(request("/v1/fail"));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        code: "guard_failed",
        message: "deps are not done",
        details: { guard: "deps_done" },
      },
    });
  });

  test("other errors are a 500 that doesn't leak the message, and are reported", async () => {
    const errors: unknown[] = [];
    const router = new Router().get("/v1/boom", () => {
      throw new Error("secret detail");
    });
    const response = await handlerFor(router, errors)(request("/v1/boom"));
    expect(response.status).toBe(500);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.code).toBe("internal");
    expect(body.error.message).not.toContain("secret");
    expect(errors).toHaveLength(1);
  });

  test("route parameters are decoded and passed on", async () => {
    const router = new Router().get("/v1/tickets/:key", ({ params }) => json(params));
    const response = await handlerFor(router)(request("/v1/tickets/DASH%2D7"));
    expect(await response.json()).toEqual({ key: "DASH-7" });
  });

  test("an unknown project from the store is a 404", async () => {
    store = await Store.open({ dataDir: dir });
    const s = store;
    const router = new Router().get("/v1/projects/:slug/tickets", ({ params }) =>
      json(s.tickets(params.slug as string)),
    );
    const response = await handlerFor(router)(request("/v1/projects/nope/tickets"));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "not_found", details: { project: "nope" } },
    });
  });
});

test("errors Bun raises outside a handler are reported and answered as a 500", async () => {
  const errors: unknown[] = [];
  const hook = serverErrorHook((error) => errors.push(error));
  const response = hook(new Error("socket trouble"));
  expect(response.status).toBe(500);
  expect(((await response.json()) as ErrorBody).error.code).toBe("internal");
  expect(errors).toHaveLength(1);
});

describe("bind", () => {
  test("refuses a public address at start-up", async () => {
    store = await Store.open({ dataDir: dir });
    expect(() => startServer({ store, humanToken: TOKEN, bind: "0.0.0.0:0" })).toThrow(BindError);
  });

  test("refuses plain HTTP on a private address", async () => {
    store = await Store.open({ dataDir: dir });
    expect(() => startServer({ store, humanToken: TOKEN, bind: "192.168.1.2:0" })).toThrow(
      /plain HTTP/,
    );
  });

  test("listens on the loopback address it was given", async () => {
    const s = await start();
    expect(s.url.hostname).toBe("127.0.0.1");
    expect(s.url.protocol).toBe("http:");
    expect(s.port).toBeGreaterThan(0);
  });
});

describe("TLS", () => {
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

  async function startWith(options: Partial<ServerOptions>): Promise<EngineServer> {
    store = await Store.open({ dataDir: dir });
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", ...options });
    return server;
  }

  const insecure = { tls: { rejectUnauthorized: false } };

  test("serves HTTPS when tls_cert and tls_key are set", async () => {
    const s = await startWith({ tls: { cert, key } });
    expect(s.url.protocol).toBe("https:");
    const response = await fetch(new URL("/v1/health", s.url), { headers: auth, ...insecure });
    expect(response.status).toBe(200);
  });

  test("empty paths mean plain HTTP", async () => {
    const s = await startWith({ tls: { cert: "", key: "" } });
    expect(s.url.protocol).toBe("http:");
  });

  test.each([
    ["only tls_cert", () => ({ cert })],
    ["only tls_key", () => ({ key })],
    ["a missing certificate", () => ({ cert: join(tlsDir, "nope.pem"), key })],
    ["a missing key", () => ({ cert, key: join(tlsDir, "nope.pem") })],
  ])("refuses to start with %s", async (_, paths) => {
    store = await Store.open({ dataDir: dir });
    expect(() =>
      startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", tls: paths() }),
    ).toThrow(TlsError);
  });

  test("refuses a file that isn't PEM", async () => {
    const junk = join(tlsDir, "junk.pem");
    await writeFile(junk, "not a certificate\n");
    await expect(startWith({ tls: { cert: junk, key } })).rejects.toThrow(/not a PEM file/);
  });

  test("refuses a certificate OpenSSL can't use", async () => {
    const broken = join(tlsDir, "broken.pem");
    await writeFile(broken, "-----BEGIN CERTIFICATE-----\nxx\n-----END CERTIFICATE-----\n");
    await expect(startWith({ tls: { cert: broken, key } })).rejects.toThrow(TlsError);
  });

  test("allows a private address with HTTPS (checked before binding)", async () => {
    // The test machine may not own 192.168.1.2, so binding itself may fail;
    // what matters is that the bind rules let it through.
    let refused: unknown;
    try {
      await startWith({ bind: "192.168.1.2:0", tls: { cert, key } });
    } catch (error) {
      refused = error;
    }
    expect(refused).not.toBeInstanceOf(BindError);
    expect(refused).not.toBeInstanceOf(TlsError);
  });

  test("a public address with allow_public_bind and HTTPS starts and logs a warning", async () => {
    const warnings: string[] = [];
    const s = await startWith({
      bind: "0.0.0.0:0",
      allowPublicBind: true,
      tls: { cert, key },
      onWarning: (message) => warnings.push(message),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("allow_public_bind");
    const response = await fetch(`https://127.0.0.1:${s.port}/v1/health`, {
      headers: auth,
      ...insecure,
    });
    expect(response.status).toBe(200);
  });

  test("a public address with allow_public_bind still needs HTTPS", async () => {
    await expect(startWith({ bind: "0.0.0.0:0", allowPublicBind: true })).rejects.toThrow(
      /plain HTTP/,
    );
  });

  test("no warning on a loopback address, even with allow_public_bind", async () => {
    const warnings: string[] = [];
    await startWith({ allowPublicBind: true, onWarning: (message) => warnings.push(message) });
    expect(warnings).toEqual([]);
  });
});
