/**
 * The board-bridge sidecar (§7.9): it exchanges the one-time code for the run
 * token, forwards only the six operations with it, refuses everything else,
 * and the token never reaches the sandbox.
 */
import { afterEach, expect, test } from "bun:test";
import { runClient } from "./client.ts";
import { Bridge, BridgeError, exchangeCode, sidecarConfig, startSidecar } from "./sidecar.ts";
import { BRIDGE_CONTRACT, BRIDGE_VERSION } from "./version.ts";

const TOKEN = "run-token-0123456789abcdef";
const ENGINE = "http://127.0.0.1:7317";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** A stand-in engine: records calls and answers with `respond`. */
function engine(respond: (call: Call) => Response = () => Response.json({ ok: true })) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body as string | undefined,
    };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

function bridge(fetcher: typeof fetch, log: string[] = [], token: string | null = TOKEN) {
  return new Bridge({
    engineUrl: ENGINE,
    runId: "r_0123456789ab",
    token,
    ...(token === null ? { problem: "the board engine refused the bridge code (403)" } : {}),
    fetch: fetcher,
    log: (line) => log.push(line),
  });
}

function request(method: string, path: string, body?: unknown, headers = {}) {
  return new Request(`http://127.0.0.1:9/${path.replace(/^\//, "")}`, {
    method,
    headers,
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
}

test("sidecarConfig reads the run's environment and needs all of it", () => {
  expect(
    sidecarConfig({
      BOARD_URL: "https://homelab:7317/",
      BOARD_RUN: "r_1",
      BOARD_BRIDGE_CODE: "c",
      SIDECAR_PORT: "4100",
    }),
  ).toEqual({ engineUrl: "https://homelab:7317", runId: "r_1", code: "c", port: 4100 });
  expect(() => sidecarConfig({ BOARD_URL: "x", SIDECAR_PORT: "1" })).toThrow(
    /BOARD_RUN, BOARD_BRIDGE_CODE are not set/,
  );
  expect(() =>
    sidecarConfig({ BOARD_URL: "x", BOARD_RUN: "r", BOARD_BRIDGE_CODE: "c", SIDECAR_PORT: "0" }),
  ).toThrow(BridgeError);
});

test("exchangeCode posts the code to the run's bridge endpoint and returns the token", async () => {
  const e = engine(() => Response.json({ token: TOKEN }));
  expect(await exchangeCode(ENGINE, "r_1", "code-1", { fetch: e.fetcher })).toBe(TOKEN);
  expect(e.calls).toHaveLength(1);
  expect(e.calls[0]).toMatchObject({
    url: `${ENGINE}/v1/runs/r_1/bridge`,
    method: "POST",
    body: JSON.stringify({ code: "code-1" }),
  });
  expect(e.calls[0]?.headers.authorization).toBeUndefined();
  // The sidecar's own contract (§4.6), the exchange included.
  expect(e.calls[0]?.headers["Board-Contract"]).toBe(String(BRIDGE_CONTRACT));
});

test("an exchange refused for the contract says which side is older and how to rebuild (§4.6)", async () => {
  const refuse = (min: number, max: number) =>
    engine(() =>
      Response.json(
        {
          error: {
            code: "contract_mismatch",
            message: "…",
            details: {
              client_contract: BRIDGE_CONTRACT,
              contract: max,
              min_contract: min,
              version: "9.1.0",
            },
          },
        },
        { status: 409 },
      ),
    );
  const older = exchangeCode(ENGINE, "r_1", "c", {
    fetch: refuse(BRIDGE_CONTRACT + 1, BRIDGE_CONTRACT + 2).fetcher,
  });
  await expect(older).rejects.toThrow(
    `board-bridge ${BRIDGE_VERSION} (contract ${BRIDGE_CONTRACT}) is too old for the board engine 9.1.0 (contract ${BRIDGE_CONTRACT + 1}–${BRIDGE_CONTRACT + 2})`,
  );
  await expect(older).rejects.toThrow("omac/board-bridge/install/install.sh");
  const newer = exchangeCode(ENGINE, "r_1", "c", { fetch: refuse(0, 0).fetcher });
  await expect(newer).rejects.toThrow("is too new for the board engine 9.1.0 (contract 0)");
});

test("exchangeCode tries again only while the engine can't be reached", async () => {
  let n = 0;
  const flaky = (async () => {
    n++;
    if (n < 3) throw new Error("connection refused");
    return Response.json({ token: TOKEN });
  }) as unknown as typeof fetch;
  expect(await exchangeCode(ENGINE, "r_1", "c", { fetch: flaky, delayMs: 0 })).toBe(TOKEN);
  expect(n).toBe(3);

  const refused = engine(() =>
    Response.json({ error: { code: "bridge_code_refused", message: "used" } }, { status: 403 }),
  );
  await expect(
    exchangeCode(ENGINE, "r_1", "c", { fetch: refused.fetcher, delayMs: 0 }),
  ).rejects.toThrow("the board engine refused the bridge code (403: used)");
  expect(refused.calls).toHaveLength(1);

  const down = (async () => {
    throw new Error("connection refused");
  }) as unknown as typeof fetch;
  await expect(exchangeCode(ENGINE, "r_1", "c", { fetch: down, delayMs: 0 })).rejects.toThrow(
    /can't reach the board engine/,
  );
  const empty = engine(() => Response.json({}));
  await expect(exchangeCode(ENGINE, "r_1", "c", { fetch: empty.fetcher })).rejects.toThrow(
    /no token/,
  );
});

test("exchangeCode gives up on a hung engine, and a refusal after it says the code may be spent", async () => {
  // Never answers, until the request's signal aborts it.
  const hung = ((_url: string, init?: RequestInit) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;
  await expect(
    exchangeCode(ENGINE, "r_1", "c", { fetch: hung, delayMs: 0, timeoutMs: 20, attempts: 2 }),
  ).rejects.toThrow(/can't reach the board engine/);

  let n = 0;
  const spentByTheFirst = (async () => {
    n++;
    if (n === 1) throw new DOMException("The operation timed out.", "TimeoutError");
    return Response.json(
      { error: { code: "bridge_code_refused", message: "spent" } },
      { status: 403 },
    );
  }) as unknown as typeof fetch;
  await expect(
    exchangeCode(ENGINE, "r_1", "c", { fetch: spentByTheFirst, delayMs: 0 }),
  ).rejects.toThrow(
    "the board engine refused the bridge code (403: spent); an earlier try got no answer (The operation timed out.) and may have spent the code",
  );
});

test("a refusal after a try that couldn't connect doesn't say the code may be spent", async () => {
  let n = 0;
  const refusedFirst = (async () => {
    n++;
    if (n === 1) {
      throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
        code: "ConnectionRefused",
      });
    }
    return Response.json(
      { error: { code: "bridge_code_refused", message: "spent" } },
      { status: 403 },
    );
  }) as unknown as typeof fetch;
  const refusal = exchangeCode(ENGINE, "r_1", "c", { fetch: refusedFirst, delayMs: 0 });
  await expect(refusal).rejects.toThrow("the board engine refused the bridge code (403: spent)");
  await expect(refusal).rejects.not.toThrow(/may have spent/);
});

test("a refusal after a try whose connection broke says the code may be spent", async () => {
  let n = 0;
  const abortedFirst = (async () => {
    n++;
    if (n === 1) throw Object.assign(new TypeError("reset"), { code: "ECONNRESET" });
    return Response.json({ error: { message: "spent" } }, { status: 403 });
  }) as unknown as typeof fetch;
  await expect(
    exchangeCode(ENGINE, "r_1", "c", { fetch: abortedFirst, delayMs: 0 }),
  ).rejects.toThrow(/may have spent the code/);
});

test("the six operations are forwarded with the run token, and only their body", async () => {
  const e = engine();
  const b = bridge(e.fetcher);
  const cases: [string, string, unknown][] = [
    ["POST", "/v1/tickets/DASH-42/submit", { summary: "done" }],
    ["POST", "/v1/tickets/DASH-42/reviews", { verdict: "pass" }],
    ["POST", "/v1/projects/dash/tickets", { title: "Found", discovered_from: "DASH-42" }],
    ["POST", "/v1/drafts", { tickets: [] }],
    ["GET", "/v1/tickets/DASH-42", undefined],
    ["POST", "/v1/tickets/DASH-42/permissions/request", { sets: ["mail"], reason: "Mail" }],
  ];
  for (const [method, path, body] of cases) {
    const response = await b.handle(
      request(method, `${path}?as=human`, body, {
        authorization: "Bearer sandbox-guess",
        "x-http-method-override": "DELETE",
        "x-omac-facade-token": "facade",
      }),
    );
    expect(response.status).toBe(200);
  }
  expect(e.calls.map((c) => `${c.method} ${c.url}`)).toEqual(
    cases.map(([method, path]) => `${method} ${ENGINE}${path}`),
  );
  for (const [i, call] of e.calls.entries()) {
    const body = cases[i]?.[2];
    expect(call.headers).toEqual({
      authorization: `Bearer ${TOKEN}`,
      "Board-Contract": String(BRIDGE_CONTRACT),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    });
    expect(call.body).toBe(body === undefined ? undefined : JSON.stringify(body));
  }
});

test("a chat's reply and reads are forwarded, with the query they take (§9.3)", async () => {
  const e = engine();
  const b = bridge(e.fetcher);
  const reply = "/v1/chats/c_0123456789ab/replies";
  expect((await b.handle(request("POST", reply, { text: "Hello" }))).status).toBe(200);
  const inbox = await b.handle(request("GET", "/v1/inbox?project=dash&as=human", undefined));
  expect(inbox.status).toBe(200);
  expect((await b.handle(request("GET", "/v1/projects/dash/tickets?status=todo"))).status).toBe(
    200,
  );
  expect(e.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    `POST ${ENGINE}${reply}`,
    `GET ${ENGINE}/v1/inbox?project=dash`,
    `GET ${ENGINE}/v1/projects/dash/tickets?status=todo`,
  ]);
  expect(e.calls[0]?.body).toBe('{"text":"Hello"}');
});

test("any other operation is refused and never reaches the engine", async () => {
  const e = engine();
  const b = bridge(e.fetcher);
  const refused: [string, string, unknown?][] = [
    ["PATCH", "/v1/tickets/DASH-42", { status: "done" }],
    ["POST", "/v1/tickets/DASH-42/transition", { to: "done" }],
    ["POST", "/v1/tickets/DASH-42/decision", { decision: "approve" }],
    ["POST", "/v1/tickets/DASH-42/permissions/approve", {}],
    ["POST", "/v1/tickets/DASH-42/permissions/refuse", {}],
    ["DELETE", "/v1/tickets/DASH-42"],
    ["GET", "/v1/projects/dash/chats"],
    ["POST", "/v1/chats/c_0123456789ab/messages", { text: "x" }],
    ["POST", "/v1/runs/r_0123456789ab/bridge", { code: "x" }],
    ["POST", "/v1/runs/r_0123456789ab/cancel", {}],
    ["GET", "/v1/runs/r_0123456789ab/attach"],
    ["GET", "/v1/projects"],
    ["PUT", "/v1/projects/dash/workflow", {}],
    ["GET", "/v1/inbox"],
    ["GET", "/v1/health"],
    ["GET", "/v1/events"],
    ["POST", "/v1/session", { token: "x" }],
    ["POST", "/v1/drafts/d1/accept", {}],
    ["GET", "/v1/tickets/DASH-42/../../projects"],
    ["GET", "/v1/tickets/DASH-42%2F..%2F..%2Fprojects"],
    ["GET", "/v1/tickets/DASH-42/"],
    ["GET", "/"],
    ["GET", "/token"],
  ];
  for (const [method, path, body] of refused) {
    const response = await b.handle(request(method, path, body));
    expect({ path, status: response.status }).toEqual({ path, status: 403 });
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "bridge_refused",
    );
  }
  expect(e.calls).toEqual([]);
});

test("ticket new needs discovered_from, and bodies must be JSON objects", async () => {
  const e = engine();
  const b = bridge(e.fetcher);
  const noFrom = await b.handle(request("POST", "/v1/projects/dash/tickets", { title: "x" }));
  expect(noFrom.status).toBe(403);
  const notJson = await b.handle(request("POST", "/v1/tickets/DASH-42/submit", "summary=x"));
  expect(notJson.status).toBe(400);
  const array = await b.handle(request("POST", "/v1/tickets/DASH-42/submit", "[]"));
  expect(array.status).toBe(400);
  const big = await b.handle(
    request("POST", "/v1/tickets/DASH-42/reviews", { x: "a".repeat(1024 * 1024) }),
  );
  expect(big.status).toBe(413);
  expect(e.calls).toEqual([]);
});

test("the engine's answers come back with their status, and never with the token", async () => {
  const e = engine((call) =>
    call.url.endsWith("/submit")
      ? Response.json(
          { error: { code: "transition_rejected", message: "no commits" } },
          { status: 409, headers: { "set-cookie": "s=1", "x-token": TOKEN } },
        )
      : Response.json({ echo: `Bearer ${TOKEN}`, ticket: { key: "DASH-42" } }),
  );
  const b = bridge(e.fetcher);
  const rejected = await b.handle(request("POST", "/v1/tickets/DASH-42/submit", { summary: "x" }));
  expect(rejected.status).toBe(409);
  expect([...rejected.headers.keys()]).toEqual(["content-type"]);
  expect(await rejected.json()).toEqual({
    error: { code: "transition_rejected", message: "no commits" },
  });
  const shown = await b.handle(request("GET", "/v1/tickets/DASH-42"));
  const text = await shown.text();
  expect(text).not.toContain(TOKEN);
  expect(JSON.parse(text).echo).toBe("Bearer [run token]");
});

test("without a token every operation is a 503 that says why; /status still answers", async () => {
  const e = engine();
  const b = bridge(e.fetcher, [], null);
  const response = await b.handle(request("GET", "/v1/tickets/DASH-42"));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: "bridge_unavailable", message: expect.stringContaining("refused") },
  });
  const status = await b.handle(request("GET", "/status"));
  expect(await status.json()).toEqual({
    ok: true,
    run: "r_0123456789ab",
    ready: false,
    problem: "the board engine refused the bridge code (403)",
  });
  expect(e.calls).toEqual([]);
});

test("an engine that can't be reached is a 502", async () => {
  const down = (async () => {
    throw new Error("connection refused");
  }) as unknown as typeof fetch;
  const response = await bridge(down).handle(request("GET", "/v1/tickets/DASH-42"));
  expect(response.status).toBe(502);
});

test("a change that got no answer is told apart from one the engine never took", async () => {
  const code = async (method: string, path: string, error: string) => {
    const failing = (async () => {
      throw Object.assign(new TypeError(error), { code: error });
    }) as unknown as typeof fetch;
    const body = method === "POST" ? { summary: "x" } : undefined;
    const response = await bridge(failing).handle(request(method, path, body));
    expect(response.status).toBe(502);
    return ((await response.json()) as { error: { code: string } }).error.code;
  };
  const submit = "/v1/tickets/DASH-42/submit";
  expect(await code("POST", submit, "ECONNRESET")).toBe("engine_no_answer");
  expect(await code("POST", submit, "ECONNREFUSED")).toBe("engine_unreachable");
  expect(await code("GET", "/v1/tickets/DASH-42", "ECONNRESET")).toBe("engine_unreachable");
});

// End to end: a real sidecar on 127.0.0.1, a stand-in engine, and the
// in-sandbox `board` talking to the sidecar the way it would through omac.

const servers: { stop: (force?: boolean) => unknown }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port as number;
}

test("end to end: the sandbox's board commands work and never see the run token", async () => {
  const seen: { method: string; path: string; auth: string | null; body: string }[] = [];
  let codeUses = 0;
  const fakeEngine = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const body = await req.text();
      seen.push({
        method: req.method,
        path: pathname,
        auth: req.headers.get("authorization"),
        body,
      });
      if (pathname === "/v1/runs/r_0123456789ab/bridge") {
        codeUses++;
        if (codeUses > 1 || JSON.parse(body).code !== "one-time") {
          return Response.json(
            { error: { code: "bridge_code_refused", message: "x" } },
            { status: 403 },
          );
        }
        return Response.json({ token: TOKEN });
      }
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
      }
      if (pathname === "/v1/tickets/DASH-42" && req.method === "GET") {
        return Response.json({
          project: "dash",
          ticket: { key: "DASH-42", title: "Export", status: "in_progress", body: "Do it." },
        });
      }
      if (pathname.endsWith("/submit")) {
        return Response.json({ ticket: { key: "DASH-42", status: "agent_review" }, commits: 2 });
      }
      if (pathname === "/v1/projects/dash/tickets") {
        return Response.json(
          { project: "dash", ticket: { key: "DASH-43", title: "Typo", status: "triage" } },
          { status: 201 },
        );
      }
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    },
  });
  servers.push(fakeEngine);

  const log: string[] = [];
  const port = freePort();
  const env = {
    BOARD_URL: `http://127.0.0.1:${fakeEngine.port}`,
    BOARD_RUN: "r_0123456789ab",
    BOARD_BRIDGE_CODE: "one-time",
    SIDECAR_PORT: String(port),
  };
  const { server } = await startSidecar(env, { log: (line) => log.push(line) });
  servers.push(server);
  expect(server.hostname).toBe("127.0.0.1");
  expect(codeUses).toBe(1);

  // The sandbox's environment: omac's facade variables, no board token.
  const sandboxEnv = {
    OMAC_BOARD_BRIDGE_BASE: `http://127.0.0.1:${port}`,
    OMAC_FACADE_TOKEN: "facade",
    BOARD_RUN: "r_0123456789ab",
    BOARD_BRIDGE_CODE: "one-time",
  };
  const out: string[] = [];
  const err: string[] = [];
  const board = (...argv: string[]) =>
    runClient(argv, {
      env: sandboxEnv,
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    });

  expect(await board("ticket", "show", "DASH-42")).toBe(0);
  expect(await board("submit", "DASH-42", "--summary", "Add export")).toBe(0);
  expect(
    await board("--json", "ticket", "new", "--discovered-from", "DASH-42", "--title", "Typo"),
  ).toBe(0);
  expect(out[0]).toContain("DASH-42  Export");
  expect(out[1]).toBe("Submitted DASH-42: now agent_review (2 commits)");
  expect(JSON.parse(out[2] as string).ticket.key).toBe("DASH-43");

  // The spent code is no use from the sandbox, through the sidecar or not.
  const status = await fetch(`http://127.0.0.1:${port}/status`);
  const statusText = await status.text();
  expect(JSON.parse(statusText)).toMatchObject({ ready: true });
  const bridgeAgain = await fetch(`http://127.0.0.1:${port}/v1/runs/r_0123456789ab/bridge`, {
    method: "POST",
    body: JSON.stringify({ code: "one-time" }),
  });
  expect(bridgeAgain.status).toBe(403);
  expect(await board("ticket", "move", "DASH-42", "done")).toBe(2);
  expect(await board("ticket", "edit", "DASH-42", "--title", "x")).toBe(2);

  // Every request after the exchange carried the token; nothing the sandbox
  // got back or the sidecar logged holds it.
  expect(seen[0]?.path).toBe("/v1/runs/r_0123456789ab/bridge");
  expect(seen.slice(1).every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
  expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
    "POST /v1/runs/r_0123456789ab/bridge",
    "GET /v1/tickets/DASH-42",
    "POST /v1/tickets/DASH-42/submit",
    "GET /v1/tickets/DASH-42",
    "POST /v1/projects/dash/tickets",
  ]);
  for (const text of [...out, ...err, ...log, statusText, await bridgeAgain.text()]) {
    expect(text).not.toContain(TOKEN);
  }
});

test("end to end: a refused code still starts the sidecar, which says why", async () => {
  const fakeEngine = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({ error: { code: "bridge_code_refused", message: "spent" } }, { status: 403 }),
  });
  servers.push(fakeEngine);
  const port = freePort();
  const { server } = await startSidecar(
    {
      BOARD_URL: `http://127.0.0.1:${fakeEngine.port}`,
      BOARD_RUN: "r_1",
      BOARD_BRIDGE_CODE: "c",
      SIDECAR_PORT: String(port),
    },
    { log: () => {} },
  );
  servers.push(server);
  const err: string[] = [];
  const code = await runClient(["submit", "DASH-1", "--summary", "x"], {
    env: { OMAC_BOARD_BRIDGE_BASE: `http://127.0.0.1:${port}/` },
    out: () => {},
    err: (t) => err.push(t),
  });
  expect(code).toBe(1);
  expect(err.join("\n")).toContain("refused the bridge code (403: spent) (bridge_unavailable)");
});

test("exchangeCode waits out an engine update: the refusal didn't spend the code (§4.6)", async () => {
  let calls = 0;
  const updating = () => refused.clone() as Response;
  const refused = Response.json({ error: { code: "updating", message: "" } }, { status: 503 });
  const answers: (Response | Error)[] = [
    updating(),
    // Gone for longer than the usual tries.
    ...Array.from({ length: 5 }, () => new TypeError("connection refused")),
    updating(),
    Response.json({ token: TOKEN }),
  ];
  const fetcher = (async () => {
    const answer = answers[calls++];
    if (answer instanceof Response) return answer;
    throw answer;
  }) as unknown as typeof fetch;
  const options = { fetch: fetcher, delayMs: 0, updating: { retryMs: 1000, pollMs: 1 } };
  expect(await exchangeCode(ENGINE, "r_1", "c", options)).toBe(TOKEN);
  expect(calls).toBe(8);
  const always = (async () => updating()) as unknown as typeof fetch;
  await expect(
    exchangeCode(ENGINE, "r_1", "c", { fetch: always, updating: { retryMs: 10, pollMs: 1 } }),
  ).rejects.toThrow("503");
});
