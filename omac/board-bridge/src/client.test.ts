/** The in-sandbox board commands (§7.9) against a stand-in sidecar. */
import { expect, test } from "bun:test";
import { parseArgs, runClient } from "./client.ts";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function sandbox(respond: (call: Call) => Response, files: Record<string, string> = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body === undefined ? undefined : JSON.parse(init.body as string),
    };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  const env: Record<string, string> = {
    OMAC_BOARD_BRIDGE_BASE: "http://127.0.0.1:5000/board-bridge/",
    OMAC_FACADE_TOKEN: "f",
    BOARD_TICKET: "DASH-1",
  };
  const board = (...argv: string[]) =>
    runClient(argv, {
      env,
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      fetch: fetcher,
      updating: { retryMs: 200, pollMs: 1 },
      readFile: async (path) => {
        const text = files[path];
        if (text === undefined) throw new Error("ENOENT");
        return text;
      },
    });
  return { board, calls, out, err, env };
}

const BASE = "http://127.0.0.1:5000/board-bridge";

test("board submit posts the summary through the facade, with no board token", async () => {
  const s = sandbox(() =>
    Response.json({ ticket: { key: "DASH-1", status: "agent_review" }, commits: 1 }),
  );
  expect(await s.board("submit", "DASH-1", "--summary", "Did it")).toBe(0);
  expect(s.calls).toEqual([
    {
      url: `${BASE}/v1/tickets/DASH-1/submit`,
      method: "POST",
      headers: { "x-omac-facade-token": "f", "content-type": "application/json" },
      body: { summary: "Did it" },
    },
  ]);
  expect(s.out).toEqual(["Submitted DASH-1: now agent_review (1 commit)"]);
});

test("board review submit and draft submit send the file's JSON", async () => {
  const s = sandbox(
    (call) =>
      Response.json(
        call.url.endsWith("/v1/drafts")
          ? { draft: { id: "d1" } }
          : { ticket: { key: "DASH-1", status: "human_review" } },
      ),
    { "review.json": '{"verdict":"pass"}', "draft.json": '{"tickets":[]}', "bad.json": "{" },
  );
  expect(await s.board("review", "submit", "DASH-1", "--file", "review.json")).toBe(0);
  expect(await s.board("draft", "submit", "--file=draft.json")).toBe(0);
  expect(s.calls.map((c) => [c.method, c.url, c.body])).toEqual([
    ["POST", `${BASE}/v1/tickets/DASH-1/reviews`, { verdict: "pass" }],
    ["POST", `${BASE}/v1/drafts`, { tickets: [] }],
  ]);
  expect(s.out).toEqual(["Review of DASH-1 submitted: now human_review", "Draft d1 submitted"]);
  expect(await s.board("review", "submit", "DASH-1", "--file", "bad.json")).toBe(1);
  expect(await s.board("draft", "submit", "--file", "missing.json")).toBe(1);
  expect(s.err.join("\n")).toContain("bad.json is not JSON");
  expect(s.err.join("\n")).toContain("can't read missing.json");
});

test("board permissions request asks for the run's own ticket (§7.12)", async () => {
  const s = sandbox(() => Response.json({ granted: false, requested: ["mail"] }));
  expect(await s.board("permissions", "request", "mail", "--reason", "Mail the notes")).toBe(0);
  expect(s.calls.map((c) => [c.method, c.url, c.body])).toEqual([
    [
      "POST",
      `${BASE}/v1/tickets/DASH-1/permissions/request`,
      { sets: ["mail"], reason: "Mail the notes" },
    ],
  ]);
  expect(s.out[0]).toContain("This run is over: stop here.");
});

test("board ticket new finds the project from the ticket it was discovered from", async () => {
  const s = sandbox(
    (call) =>
      call.method === "GET"
        ? Response.json({
            project: "dash",
            ticket: { key: "DASH-1", title: "x", status: "in_progress" },
          })
        : Response.json(
            { project: "dash", ticket: { key: "DASH-9", title: "Typo", status: "triage" } },
            { status: 201 },
          ),
    { "body.md": "Found a typo." },
  );
  expect(
    await s.board(
      "ticket",
      "new",
      "--discovered-from",
      "DASH-1",
      "--title",
      "Typo",
      "--type",
      "bug",
      "--body-file",
      "body.md",
      "--label",
      "docs,ux",
      "--priority",
      "2",
      "--depends-on",
      "DASH-1",
      "--permission",
      "registries",
      "--reason",
      "It installs packages",
    ),
  ).toBe(0);
  expect(s.calls.map((c) => [c.method, c.url])).toEqual([
    ["GET", `${BASE}/v1/tickets/DASH-1`],
    ["POST", `${BASE}/v1/projects/dash/tickets`],
  ]);
  expect(s.calls[1]?.body).toEqual({
    type: "bug",
    title: "Typo",
    discovered_from: "DASH-1",
    body: "Found a typo.",
    labels: ["docs", "ux"],
    priority: 2,
    depends_on: ["DASH-1"],
    permissions: [{ set: "registries", reason: "It installs packages" }],
  });
  expect(s.out).toEqual(["Created DASH-9 (triage): Typo"]);
  // With the project given, it goes straight there.
  expect(
    await s.board("ticket", "new", "dash", "--discovered-from", "DASH-1", "--title", "T"),
  ).toBe(0);
  expect(s.calls[2]?.url).toBe(`${BASE}/v1/projects/dash/tickets`);
});

test("board ticket new says when the engine added a duplicate as a comment (§9.2)", async () => {
  const s = sandbox(() =>
    Response.json({
      project: "dash",
      duplicate: true,
      ticket: { key: "DASH-2", title: "Fix the login page", status: "todo" },
    }),
  );
  expect(
    await s.board("ticket", "new", "dash", "--discovered-from", "DASH-1", "--title", "fix login"),
  ).toBe(0);
  expect(s.out).toEqual([
    "DASH-2 has the same title; added as a comment to it: Fix the login page",
  ]);
});

test("board ticket show prints the ticket, and --json the answer", async () => {
  const detail = {
    project: "dash",
    ticket: {
      key: "DASH-1",
      title: "Export",
      status: "in_progress",
      type: "task",
      labels: ["a", "b"],
      body: "Body\n",
    },
  };
  const s = sandbox(() => Response.json(detail));
  expect(await s.board("ticket", "show", "DASH-1")).toBe(0);
  expect(s.out[0]).toBe(
    "DASH-1  Export\nproject: dash\nstatus: in_progress\ntype: task\nlabels: a, b\n\nBody",
  );
  expect(await s.board("ticket", "show", "DASH-1", "--json")).toBe(0);
  expect(JSON.parse(s.out[1] as string)).toEqual(detail);
});

test("a chat replies and reads its project (§9.3)", async () => {
  const s = sandbox(({ url }) =>
    Response.json(
      url.includes("/replies")
        ? { message: { seq: 4 } }
        : url.includes("/runs")
          ? { runs: [{ id: "r_1", kind: "implement", state: "failed", error: "it\nbroke" }] }
          : url.includes("/inbox")
            ? { items: [{ kind: "draft", ticket: null, draft: "2026-12-01-x", title: "Split" }] }
            : { project: "dash", ticket: { key: "DASH-1", title: "One", status: "todo" } },
    ),
  );
  expect(await s.board("chat", "reply", "Hi")).toBe(1);
  s.env.BOARD_CHAT = "c_0123456789ab";
  expect(await s.board("chat", "reply", "Hi")).toBe(0);
  expect(await s.board("ticket", "show", "DASH-1", "--runs")).toBe(0);
  expect(await s.board("inbox", "--project", "dash")).toBe(0);
  expect(s.calls.map((c) => new URL(c.url).pathname.replace(/^.*(?=\/v1)/, ""))).toEqual([
    "/v1/chats/c_0123456789ab/replies",
    "/v1/tickets/DASH-1",
    "/v1/tickets/DASH-1/runs",
    "/v1/inbox",
  ]);
  expect(s.out[0]).toBe("Replied (message 4)");
  expect(s.out[1]).toContain("  r_1  -  implement  failed  -  it broke");
  expect(s.out[2]).toBe("  draft  -  2026-12-01-x  Split  -");
});

test("errors print the message and code; --json prints the error body", async () => {
  const error = { error: { code: "bridge_refused", message: "not that" } };
  const s = sandbox(() => Response.json(error, { status: 403 }));
  expect(await s.board("ticket", "show", "DASH-1")).toBe(1);
  expect(s.err).toEqual(["board: not that (bridge_refused)"]);
  expect(await s.board("--json", "ticket", "show", "DASH-1")).toBe(1);
  expect(JSON.parse(s.out[0] as string)).toEqual(error);
  const omac = sandbox(
    () => new Response("denied", { status: 403, headers: { "x-omac-reason": "approval-denied" } }),
  );
  expect(await omac.board("ticket", "show", "DASH-1")).toBe(1);
  expect(omac.err[0]).toContain("403 (approval-denied)");
});

test("other commands and bad arguments are usage errors that call nothing", async () => {
  const s = sandbox(() => Response.json({}));
  for (const argv of [
    ["ticket", "move", "DASH-1", "done"],
    ["ticket", "edit", "DASH-1"],
    ["ticket", "list"],
    ["ticket", "show", "DASH-1", "--runs=yes"],
    ["chat", "reply"],
    ["chat", "list", "dash"],
    ["draft", "accept", "d1"],
    ["inbox"],
    ["attach", "DASH-1"],
    ["review", "show"],
    ["submit", "DASH-1"],
    ["submit", "--summary", "x"],
    ["submit", "DASH-1", "DASH-2", "--summary", "x"],
    ["submit", "DASH-1", "--summary", "x", "--status", "done"],
    ["review", "submit", "DASH-1"],
    ["draft", "submit"],
    ["ticket", "new", "--title", "x"],
    ["ticket", "new", "--discovered-from", "DASH-1"],
    ["ticket", "new", "--discovered-from", "DASH-1", "--title", "x", "--status", "done"],
    ["ticket", "new", "--discovered-from", "DASH-1", "--title", "x", "--priority", "high"],
    ["ticket", "new", "--discovered-from", "DASH-1", "--title", "x", "--reason", "y"],
    ["permissions"],
    ["permissions", "approve", "DASH-1"],
    ["permissions", "request", "mail"],
    ["permissions", "request", "--reason", "x"],
  ]) {
    expect({ argv, code: await s.board(...argv) }).toEqual({ argv, code: 2 });
  }
  expect(s.calls).toEqual([]);
  expect(await s.board("--help")).toBe(0);
  expect(s.out[0]).toContain("review submit <KEY>");
});

test("outside an omac sandbox it says the skill isn't there", async () => {
  const err: string[] = [];
  const code = await runClient(["ticket", "show", "DASH-1"], {
    env: {},
    out: () => {},
    err: (t) => err.push(t),
  });
  expect(code).toBe(1);
  expect(err[0]).toContain("OMAC_BOARD_BRIDGE_BASE is not set");
});

test("parseArgs takes --flag value, --flag=value, lists and --", () => {
  const args = parseArgs(["a", "--x", "1", "--l=p,q", "--l", "r", "--", "--y"], {
    x: "string",
    l: "list",
  });
  expect(args.positionals).toEqual(["a", "--y"]);
  expect(args.flags.get("x")).toBe("1");
  expect(args.lists.get("l")).toEqual(["p", "q", "r"]);
  expect(() => parseArgs(["-x"], {})).toThrow(/unknown option -x/);
  expect(() => parseArgs(["--x"], { x: "string" })).toThrow(/needs a value/);
  expect(() => parseArgs(["--x", "1", "--x", "2"], { x: "string" })).toThrow(/twice/);
});

const refusal = (status: number, code: string) =>
  Response.json({ error: { code, message: code } }, { status });

test("a submit made while the engine updates goes through once it takes it (§4.6)", async () => {
  const answers = [
    refusal(503, "updating"),
    refusal(502, "engine_unreachable"),
    refusal(503, "updating"),
    Response.json({ ticket: { key: "DASH-1", status: "agent_review" }, commits: 1 }),
  ];
  const s = sandbox(() => answers.shift() as Response);
  expect(await s.board("submit", "DASH-1", "--summary", "Did it")).toBe(0);
  expect(s.calls).toHaveLength(4);
  expect(s.err).toHaveLength(1);
  expect(s.err[0]).toContain("updating");
});

test("an engine that updates for too long, or is only unreachable, is an error", async () => {
  const updating = sandbox(() => refusal(503, "updating"));
  expect(await updating.board("submit", "DASH-1", "--summary", "x")).toBe(1);
  expect(updating.err.at(-1)).toContain("(updating)");
  const down = sandbox(() => refusal(502, "engine_unreachable"));
  expect(await down.board("submit", "DASH-1", "--summary", "x")).toBe(1);
  expect(down.calls).toHaveLength(1);
});

test("a change the engine may have taken isn't sent again, and the agent is told", async () => {
  const answers = [refusal(503, "updating"), refusal(502, "engine_no_answer")];
  const s = sandbox(() => answers.shift() as Response);
  expect(await s.board("submit", "DASH-1", "--summary", "x")).toBe(1);
  expect(s.calls).toHaveLength(2);
  // The same between the sandbox and the sidecar.
  const reset = sandbox(() => {
    throw Object.assign(new TypeError("reset"), { code: "ECONNRESET" });
  });
  expect(await reset.board("submit", "DASH-1", "--summary", "x")).toBe(1);
  expect(reset.err.join("\n")).toContain("may have been done");
  expect(await reset.board("ticket", "show", "DASH-1")).toBe(1);
  expect(reset.err.at(-1)).not.toContain("may have been done");
});
