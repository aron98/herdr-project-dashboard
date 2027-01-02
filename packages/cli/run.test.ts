/**
 * `board run restart | cancel | take-over` (§7.8, §13.4) against a stand-in
 * engine; against the real one, with the fake runtime, in
 * test/fake-runtime/track.e2e.test.ts.
 */
import { expect, test } from "bun:test";
import { main } from "./main.ts";

const ENV = { BOARD_URL: "http://127.0.0.1:7317/", BOARD_TOKEN: "tok" };

const RUNS = [
  { id: "r_old", kind: "implement", ticket: "DASH-4", started_at: "2026-12-01T10:00:00.000Z" },
  { id: "r_new", kind: "implement", ticket: "DASH-4", started_at: "2026-12-01T12:00:00.000Z" },
  { id: "r_rev", kind: "review", ticket: "DASH-4", started_at: "2026-12-01T13:00:00.000Z" },
];

type Respond = (method: string, path: string) => Response;

function cli(respond: Respond) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const method = init.method ?? "GET";
    calls.push(`${method} ${path}`);
    expect(init.headers).toMatchObject({ authorization: "Bearer tok" });
    return respond(method, path);
  }) as unknown as typeof fetch;
  const options = {
    env: ENV,
    home: "/nowhere",
    configDir: "/nowhere/.config/herdr-board",
    cwd: "/nowhere",
    fetch: fetcher,
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t),
  };
  return { options, out, err, calls };
}

const engine: Respond = (method, path) => {
  if (method === "GET" && path === "/v1/tickets/DASH-4/runs") return Response.json({ runs: RUNS });
  if (path.endsWith("/restart")) {
    return Response.json({ run: { id: "r_next", node: "gpu-box" }, previous: { id: "r_new" } });
  }
  if (path.endsWith("/take-over")) {
    return Response.json({ ticket: { key: "DASH-4", status: "refined" }, run: { id: "r_new" } });
  }
  if (path.endsWith("/cancel")) return Response.json({ run: { id: "r_new", state: "cancelled" } });
  return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
};

test("a ticket's key stands for its latest implementation run", async () => {
  const t = cli(engine);
  expect(await main(["run", "restart", "DASH-4"], t.options)).toBe(0);
  expect(t.calls).toEqual(["GET /v1/tickets/DASH-4/runs", "POST /v1/runs/r_new/restart"]);
  expect(t.out).toEqual(["Restarted DASH-4: a new run r_next started on gpu-box."]);
});

test("a ticket's key stands for its review run while that can be restarted (§7.8)", async () => {
  const runs = RUNS.map((r) => (r.kind === "review" ? { ...r, restartable: true } : r));
  const t = cli((method, path) =>
    method === "GET" ? Response.json({ runs }) : engine(method, path),
  );
  expect(await main(["run", "restart", "DASH-4"], t.options)).toBe(0);
  expect(t.calls.at(-1)).toBe("POST /v1/runs/r_rev/restart");
});

test("cancel by a ticket's key passes over a review run that is cancelled already (§7.8)", async () => {
  for (const [state, run] of [
    ["stopped", "r_rev"],
    ["cancelled", "r_new"],
  ]) {
    const runs = RUNS.map((r) => (r.kind === "review" ? { ...r, state, restartable: true } : r));
    const t = cli((method, path) =>
      method === "GET" ? Response.json({ runs }) : engine(method, path),
    );
    expect(await main(["run", "cancel", "DASH-4"], t.options)).toBe(0);
    expect(t.calls.at(-1)).toBe(`POST /v1/runs/${run}/cancel`);
  }
});

test("restart prints the permission sets it approved again (§7.12)", async () => {
  const t = cli((method, path) =>
    method === "GET"
      ? engine(method, path)
      : Response.json({
          run: { id: "r_next", permissions: { elevation: { sets: ["mail", "push"] } } },
        }),
  );
  expect(await main(["run", "restart", "DASH-4"], t.options)).toBe(0);
  expect(t.out).toEqual([
    "Restarted DASH-4: a new run r_next started. It has mail and push, approved by your restart.",
  ]);
});

test("a run's id is used as it is", async () => {
  const t = cli(engine);
  expect(await main(["run", "cancel", "r_old"], t.options)).toBe(0);
  expect(t.calls).toEqual(["POST /v1/runs/r_old/cancel"]);
  expect(t.out).toEqual(["Cancelled the run of run r_old."]);
});

test("take-over says where the ticket went; --json prints the answer", async () => {
  const t = cli(engine);
  expect(await main(["run", "take-over", "DASH-4"], t.options)).toBe(0);
  expect(t.calls.at(-1)).toBe("POST /v1/runs/r_new/take-over");
  expect(t.out).toEqual([
    "Took over DASH-4: it is in refined with agent: never, for you to work on.",
  ]);

  const j = cli(engine);
  expect(await main(["--json", "run", "take-over", "DASH-4"], j.options)).toBe(0);
  expect(JSON.parse(j.out[0] as string)).toMatchObject({ ticket: { status: "refined" } });
});

test.each([
  ["restart", "not_restartable", "it can't be restarted"],
  ["take-over", "cannot_take_over", "it can't be taken over"],
  ["restart", "at_capacity", "there is no room for another agent now"],
  ["restart", "unknown_permission_set", "a permission set the config doesn't define"],
  ["cancel", "not_latest", "it is no longer the ticket's latest run"],
])("a refusal (%s, %s) is shown with its reason and exits with 1", async (action, code, reason) => {
  const t = cli((method, path) =>
    method === "GET"
      ? engine(method, path)
      : Response.json({ error: { code, message: "the engine's words" } }, { status: 409 }),
  );
  expect(await main(["run", action, "DASH-4"], t.options)).toBe(1);
  const said = t.err.join("\n");
  expect(said).toContain(reason);
  expect(said).toContain("the engine's words");
  expect(said).toContain(`(${code})`);

  const j = cli((method, path) =>
    method === "GET"
      ? engine(method, path)
      : Response.json({ error: { code, message: "the engine's words" } }, { status: 409 }),
  );
  expect(await main(["--json", "run", action, "DASH-4"], j.options)).toBe(1);
  expect(JSON.parse(j.out[0] as string)).toEqual({
    error: { code, message: "the engine's words" },
  });
});

test("a restart whose new run didn't start exits with 1", async () => {
  const t = cli((method, path) =>
    method === "GET"
      ? engine(method, path)
      : Response.json({ run: { id: "r_next" }, previous: {}, error: "the node refused" }),
  );
  expect(await main(["run", "restart", "DASH-4"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("didn't start: the node refused");
});

test("a ticket without an implementation run is reported", async () => {
  const t = cli(() => Response.json({ runs: [RUNS[2]] }));
  expect(await main(["run", "cancel", "DASH-4"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("DASH-4 has no implementation run");
  expect(t.calls).toEqual(["GET /v1/tickets/DASH-4/runs"]);
});

test("a wrong command line is refused with the usage, without calling the engine", async () => {
  for (const argv of [
    ["run"],
    ["run", "stop", "DASH-4"],
    ["run", "cancel"],
    ["run", "cancel", "a", "b"],
  ]) {
    const t = cli(engine);
    expect(await main(argv, t.options)).toBe(2);
    expect(t.err.join("\n")).toContain("Usage: board run restart | cancel | take-over");
    expect(t.calls).toEqual([]);
  }
});
