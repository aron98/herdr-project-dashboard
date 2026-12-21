/**
 * The version contract on the engine (§4.6): `/v1/health` reports it, and a
 * client outside `min_contract`…`contract` is refused after its credential
 * and before anything else, over HTTP, both WebSockets and the bridge
 * exchange.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BOARD_CONTRACT,
  BOARD_MIN_CONTRACT,
  ContractMismatchDetailsSchema,
  HealthSchema,
  type Run,
  WS_CLOSE_CONTRACT,
} from "@herdr-board/core";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import {
  contractRefusal,
  ENGINE_CONTRACT,
  type EngineContract,
  isContractExempt,
} from "./contract.ts";
import type { ErrorBody } from "./errors.ts";
import { type EngineServer, startServer } from "./server.ts";
import { ENGINE_VERSION } from "./version.ts";

const TOKEN = "test-token-0123456789";
const RUN_TOKEN = "run-token-0123456789";
/** An engine that serves contracts 2–3: a client of 1 is too old, one of 4 too new. */
const ENGINE: EngineContract = { version: "9.1.0", contract: 3, min_contract: 2 };

let dir: string;
let store: Store;
let server: EngineServer | undefined;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n',
  );
  await writeFile(
    join(dir, "projects/dash/tickets/DASH-1.md"),
    [
      "---",
      "key: DASH-1",
      "type: task",
      "title: One",
      "status: in_progress",
      "created: 2026-11-30T10:00:00Z",
      "updated: 2026-11-30T10:00:00Z",
      "---",
      "",
    ].join("\n"),
  );
  store = await Store.open({ dataDir: dir, watch: false });
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await server?.stop();
  server = undefined;
  await store.close();
  await removeDir(dir);
});

function start(contract?: EngineContract): EngineServer {
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    attachLog: () => {},
    ...(contract ? { contract } : {}),
  });
  return server;
}

function call(
  path: string,
  { contract, token = TOKEN, method = "GET", body }: CallOptions = {},
): Promise<Response> {
  if (!server) throw new Error("start the server first");
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (contract !== undefined) headers["Board-Contract"] = contract;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(new URL(path, server.url), {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

interface CallOptions {
  contract?: string;
  token?: string | null;
  method?: string;
  body?: unknown;
}

async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  return ((await response.json()) as ErrorBody).error;
}

describe("this build's contract", () => {
  test("is the core's, with the engine's version", () => {
    expect(ENGINE_CONTRACT).toEqual({
      version: ENGINE_VERSION,
      contract: BOARD_CONTRACT,
      min_contract: BOARD_MIN_CONTRACT,
    });
    expect(BOARD_MIN_CONTRACT).toBeLessThanOrEqual(BOARD_CONTRACT);
  });

  test("GET /v1/health reports the version and the contract range", async () => {
    start();
    const response = await call("/v1/health", { contract: String(BOARD_CONTRACT) });
    expect(response.status).toBe(200);
    const health = HealthSchema.parse(await response.json());
    expect(health).toMatchObject({
      version: ENGINE_VERSION,
      contract: BOARD_CONTRACT,
      min_contract: BOARD_MIN_CONTRACT,
    });
  });

  test("a client that sends no contract speaks 1, which this build serves", async () => {
    start();
    expect((await call("/v1/projects")).status).toBe(200);
  });
});

describe("a client outside the engine's range", () => {
  test.each([
    ["too old (none sent: 1)", undefined, 1],
    ["too old", "1", 1],
    ["too new", "4", 4],
  ])("%s is refused with 409 contract_mismatch and the engine's range", async (_, sent, client) => {
    start(ENGINE);
    const response = await call("/v1/projects", sent === undefined ? {} : { contract: sent });
    expect(response.status).toBe(409);
    const error = await errorOf(response);
    expect(error.code).toBe("contract_mismatch");
    expect(ContractMismatchDetailsSchema.parse(error.details)).toEqual({
      client_contract: client,
      contract: 3,
      min_contract: 2,
      version: "9.1.0",
    });
    expect(error.message).toContain(client === 1 ? "older" : "newer");
  });

  test.each(["2", "3", " 3 "])("contract %p is served", async (contract) => {
    start(ENGINE);
    expect((await call("/v1/projects", { contract })).status).toBe(200);
  });

  test.each(["0", "-1", "two", "1.5", ""])("a contract of %p is a 400", async (contract) => {
    start(ENGINE);
    const response = await call("/v1/projects", { contract });
    expect(response.status).toBe(400);
    expect((await errorOf(response)).details).toEqual({ field: "Board-Contract" });
  });

  test("is still asked for its token first, and learns nothing without one", async () => {
    start(ENGINE);
    const response = await call("/v1/projects", { contract: "9", token: null });
    expect(response.status).toBe(401);
    expect(JSON.stringify(await response.json())).not.toContain("9.1.0");
    const wrong = await call("/v1/health", { contract: "9", token: "nope" });
    expect(wrong.status).toBe(401);
  });

  test("may still read /v1/health and use /v1/engine/update", async () => {
    start(ENGINE);
    const health = await call("/v1/health", { contract: "1" });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ version: "9.1.0", contract: 3, min_contract: 2 });
    // Exempt from the check: it reaches the router (no route yet, M13.3).
    const update = await call("/v1/engine/update", { contract: "1" });
    expect((await errorOf(update)).code).not.toBe("contract_mismatch");
    const check = await call("/v1/engine/update/check", { contract: "1", method: "POST" });
    expect((await errorOf(check)).code).not.toBe("contract_mismatch");
  });

  test("is refused before anything else: an unknown path, and a write that changes nothing", async () => {
    start(ENGINE);
    const unknown = await call("/v1/nothing-here", { contract: "4" });
    expect(unknown.status).toBe(409);
    const before = await readdir(join(dir, "projects/dash/tickets"));
    const write = await call("/v1/projects/dash/tickets", {
      contract: "1",
      method: "POST",
      body: { type: "task", title: "Never written" },
    });
    expect(write.status).toBe(409);
    expect(await readdir(join(dir, "projects/dash/tickets"))).toEqual(before);
  });

  test("web sign-in checks the token first, then the page's contract", async () => {
    start(ENGINE);
    const signIn = (token: string, contract: string) =>
      fetch(new URL("/v1/session", server?.url), {
        method: "POST",
        headers: {
          Origin: (server as EngineServer).url.origin,
          "Content-Type": "application/json",
          "Board-Contract": contract,
        },
        body: JSON.stringify({ token }),
      });
    expect((await signIn("nope", "1")).status).toBe(401);
    const refused = await signIn(TOKEN, "1");
    expect(refused.status).toBe(409);
    expect(refused.headers.get("set-cookie")).toBeNull();
    expect((await signIn(TOKEN, "2")).status).toBe(200);
  });

  test("an agent's `board` with a run token is refused too", async () => {
    await store.writeRun(run("r_1"), { token: RUN_TOKEN });
    start(ENGINE);
    const response = await call("/v1/tickets/DASH-1", { contract: "1", token: RUN_TOKEN });
    expect(response.status).toBe(409);
    expect((await errorOf(response)).code).toBe("contract_mismatch");
    expect((await call("/v1/tickets/DASH-1", { contract: "2", token: RUN_TOKEN })).status).toBe(
      200,
    );
  });
});

describe("the exempt endpoints", () => {
  test.each([
    ["GET", "/v1/health", true],
    ["HEAD", "/v1/health", true],
    ["POST", "/v1/health", false],
    ["GET", "/v1/engine/update", true],
    ["POST", "/v1/engine/update", true],
    ["POST", "/v1/engine/update/check", true],
    ["GET", "/v1/engine/updates", false],
    ["POST", "/v1/runs/r_1/bridge", false],
    ["GET", "/v1/projects", false],
  ])("%s %s exempt: %p", (method, path, exempt) => {
    expect(isContractExempt(method, path)).toBe(exempt);
  });

  test("a refusal's text fits a WebSocket close reason", () => {
    const long: EngineContract = {
      version: "123.456.789-rc.123+build.456",
      contract: 999_999_999,
      min_contract: 999_999_998,
    };
    const reason = contractRefusal(1, long) as string;
    expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123);
    expect(contractRefusal(999_999_999, long)).toBeUndefined();
  });
});

describe("WebSockets", () => {
  async function socket(path: string, hello: Record<string, unknown>) {
    if (!server) throw new Error("start the server first");
    const url = new URL(path, server.url);
    url.protocol = "ws:";
    const ws = new WebSocket(url);
    sockets.push(ws);
    const messages: string[] = [];
    ws.addEventListener("message", (event) => messages.push(String(event.data)));
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
    );
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("the socket failed")), { once: true });
    });
    ws.send(JSON.stringify(hello));
    return { ws, messages, closed };
  }

  test.each([
    ["no contract (1)", {}],
    ["a newer one", { contract: 4 }],
  ])("the change feed closes with 4426 for %s", async (_, extra) => {
    start(ENGINE);
    const client = await socket("/v1/events/ws", { token: TOKEN, ...extra });
    const closed = await client.closed;
    expect(closed.code).toBe(WS_CLOSE_CONTRACT);
    expect(closed.reason).toContain("9.1.0");
    expect(client.messages).toEqual([]);
  });

  test("the change feed follows a client within the range", async () => {
    start(ENGINE);
    const client = await socket("/v1/events/ws", { token: TOKEN, contract: 2 });
    while (client.messages.length === 0) await Bun.sleep(5);
    expect(JSON.parse(client.messages[0] as string)).toMatchObject({ reset: false });
  });

  test("a wrong token is refused as before, whatever the contract", async () => {
    start(ENGINE);
    const client = await socket("/v1/events/ws", { token: "nope", contract: 9 });
    const closed = await client.closed;
    expect(closed.code).toBe(1008);
    expect(closed.reason).not.toContain("9.1.0");
  });

  test("attach closes with 4426 for a client outside the range", async () => {
    await store.writeRun(run("r_1", { terminal: "gpu-box/t1", state: "working" }));
    start(ENGINE);
    const client = await socket("/v1/runs/r_1/attach", { token: TOKEN, contract: 1 });
    const closed = await client.closed;
    expect(closed.code).toBe(WS_CLOSE_CONTRACT);
    expect(closed.reason).toContain("older");
  });
});

describe("the bridge exchange", () => {
  async function grant(lifeMs = 60_000): Promise<string> {
    await store.writeRun(run("r_1"));
    const code = "bridge-code-0123456789";
    await store.grantBridgeCode("r_1", code, new Date(Date.now() + lifeMs));
    return code;
  }

  test("a sidecar outside the range is refused before its code is spent", async () => {
    const code = await grant();
    start(ENGINE);
    const refused = await call("/v1/runs/r_1/bridge", {
      token: null,
      contract: "1",
      method: "POST",
      body: { code },
    });
    expect(refused.status).toBe(409);
    expect((await errorOf(refused)).code).toBe("contract_mismatch");
    // The code still works for a sidecar of a contract the engine serves.
    const exchanged = await call("/v1/runs/r_1/bridge", {
      token: null,
      contract: "3",
      method: "POST",
      body: { code },
    });
    expect(exchanged.status).toBe(200);
    const { token } = (await exchanged.json()) as { token: string };
    expect(store.runOfToken(token)?.id).toBe("r_1");
  });

  test("the code is checked first: a wrong one is refused as before, saying nothing of the contract", async () => {
    await grant();
    start(ENGINE);
    const refused = await call("/v1/runs/r_1/bridge", {
      token: null,
      contract: "1",
      method: "POST",
      body: { code: "wrong" },
    });
    expect(refused.status).toBe(403);
    expect((await errorOf(refused)).code).toBe("bridge_code_refused");
  });

  test("an expired code is refused as a bad code, saying nothing of the contract", async () => {
    const code = await grant(-1_000);
    start(ENGINE);
    const refused = await call("/v1/runs/r_1/bridge", {
      token: null,
      contract: "1",
      method: "POST",
      body: { code },
    });
    expect(refused.status).toBe(403);
    const error = await errorOf(refused);
    expect(error.code).toBe("bridge_code_refused");
    expect(JSON.stringify(error)).not.toContain("9.1.0");
  });
});

function run(id: string, fields: Partial<Run> = {}): Run {
  return {
    id,
    kind: "implement",
    project: "dash",
    ticket: "DASH-1",
    profile: "implementer",
    node: "gpu-box",
    terminal: null,
    worktree: "/home/dev/wt/DASH-1",
    branch: "board/DASH-1",
    state: "starting",
    started_at: "2026-12-01T11:00:00Z",
    ended_at: null,
    ...fields,
  };
}
